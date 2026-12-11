#!/usr/bin/env node
// codex-dispatch — dispatch tasks to Codex via the app-server JSON-RPC protocol.
//
// Transport (auto):
//   daemon : `codex app-server proxy` -> shared app-server daemon (WebSocket over the control socket).
//            Threads live in the daemon, so `codex resume <threadId>` in any terminal attaches live.
//   stdio  : private `codex app-server` child (JSONL). Fallback when the daemon is unavailable.
//
// Zero dependencies. Node >= 18.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CODEX = process.env.CODEX_BIN || 'codex';
const IS_WIN = process.platform === 'win32';
const STATE_DIR = path.join(os.homedir(), '.codex-dispatch');
const JOBS_FILE = path.join(STATE_DIR, 'jobs.jsonl');
const LOG_DIR = path.join(STATE_DIR, 'logs');
const ASK_DIR = path.join(STATE_DIR, 'asks');
const EVENTS_FILE = path.join(STATE_DIR, 'events.log'); // one line per ASK / DONE / ERROR, for Monitor (tail -F)

// ---------------------------------------------------------------- utils
const err = (...a) => process.stderr.write(a.join(' ') + '\n');
const out = (...a) => process.stdout.write(a.join(' ') + '\n');
const clip = (s, n = 200) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
function die(msg, code = 1) { err('codex-dispatch: ' + msg); process.exit(code); }
function emitEvent(kind, fields) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const line = `[${kind}] ` + Object.entries(fields).map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v ?? null)}`).join(' ');
  fs.appendFileSync(EVENTS_FILE, line + '\n');
  err(line);
}

const BOOL_FLAGS = new Set(['watch', 'detach', 'verbose', 'quiet', 'ephemeral', 'queue', 'help', 'json', 'ask', 'network']);
function parseArgs(argv) {
  const flags = {}; const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const k = a.slice(2); const nx = argv[i + 1];
      if (BOOL_FLAGS.has(k)) flags[k] = true;
      else if (nx !== undefined && !nx.startsWith('--')) { (flags[k] === undefined ? (flags[k] = nx) : (flags[k] = [].concat(flags[k], nx))); i++; }
      else flags[k] = true;
    } else pos.push(a);
  }
  return { flags, pos };
}

// ---------------------------------------------------------------- minimal WebSocket client over a duplex stream
class WsOverStream {
  constructor(readable, writable) {
    this.r = readable; this.w = writable;
    this.buf = Buffer.alloc(0); this.upgraded = false; this.frag = [];
    this.onmessage = () => {}; this.onclose = () => {};
  }
  handshake() {
    const key = randomBytes(16).toString('base64');
    this.w.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('websocket handshake timeout')), 10000);
      this.r.on('data', (d) => {
        this.buf = Buffer.concat([this.buf, d]);
        if (!this.upgraded) {
          const i = this.buf.indexOf('\r\n\r\n');
          if (i < 0) return;
          const head = this.buf.slice(0, i).toString();
          this.buf = this.buf.slice(i + 4);
          clearTimeout(t);
          if (!/^HTTP\/1\.1 101/.test(head)) return reject(new Error('handshake failed: ' + head.split('\r\n')[0]));
          this.upgraded = true; resolve();
        }
        this.#drain();
      });
      this.r.on('end', () => this.onclose());
    });
  }
  #drain() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      let mask; if (masked) { if (b.length < off + 4) return; mask = b.slice(off, off + 4); off += 4; }
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (mask) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]; }
      this.buf = b.slice(off + len);
      if (op === 0x8) { this.onclose(); return; }
      if (op === 0x9) { this.#send(0xA, payload); continue; }
      if (op === 0xA) continue;
      this.frag.push(payload);
      if (fin) { const msg = Buffer.concat(this.frag).toString('utf8'); this.frag = []; this.onmessage(msg); }
    }
  }
  #send(op, payload) {
    const len = payload.length; let head;
    if (len < 126) { head = Buffer.alloc(2); head[1] = 0x80 | len; }
    else if (len < 65536) { head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
    head[0] = 0x80 | op;
    const mask = randomBytes(4); const p = Buffer.from(payload);
    for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
    this.w.write(Buffer.concat([head, mask, p]));
  }
  send(text) { this.#send(0x1, Buffer.from(text, 'utf8')); }
  close() { try { this.#send(0x8, Buffer.alloc(0)); } catch {} }
}

// ---------------------------------------------------------------- JSON-RPC client
class AppServer {
  constructor({ transport = 'auto', log, cfg = [], verbose = false } = {}) {
    this.want = transport; this.cfg = cfg; this.verbose = verbose; this.nextId = 1; this.pending = new Map();
    this.listeners = new Set(); this.serverRequestHandler = null; this.logStream = log; this.closed = false;
  }
  async connect() {
    if (this.want === 'daemon' || this.want === 'auto') {
      try { await this.#connectDaemon(); this.transport = 'daemon'; return this; }
      catch (e) { if (this.want === 'daemon') throw e; err(`[codex-dispatch] daemon unavailable (${e.message}); falling back to private stdio app-server`); this.#kill(); }
    }
    await this.#connectStdio(); this.transport = 'stdio'; return this;
  }
  #ensureDaemon() {
    const r = spawnSync(CODEX, ['app-server', 'daemon', 'version'], { encoding: 'utf8', windowsHide: true });
    let st; try { st = JSON.parse(r.stdout); } catch {}
    if (st?.status === 'running') return st;
    const s = spawnSync(CODEX, ['app-server', 'daemon', 'start'], { encoding: 'utf8', windowsHide: true });
    if (s.status !== 0) throw new Error('daemon start failed: ' + clip(s.stderr || s.stdout));
    return st;
  }
  async #connectDaemon() {
    this.#ensureDaemon();
    this.child = spawn(CODEX, ['app-server', 'proxy'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child.stderr.on('data', (d) => this.#log('proxy-stderr', String(d)));
    this.child.on('exit', () => this.#onClose());
    this.ws = new WsOverStream(this.child.stdout, this.child.stdin);
    this.ws.onmessage = (m) => this.#onLine(m);
    this.ws.onclose = () => this.#onClose();
    await this.ws.handshake();
    this.sendRaw = (o) => this.ws.send(JSON.stringify(o));
    await this.#initialize();
  }
  async #connectStdio() {
    const args = ['app-server']; for (const c of this.cfg) args.push('-c', c);
    this.child = spawn(CODEX, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child.stderr.on('data', (d) => this.#log('server-stderr', String(d)));
    this.child.on('exit', () => this.#onClose());
    let buf = '';
    this.child.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) this.#onLine(l); }
    });
    this.sendRaw = (o) => this.child.stdin.write(JSON.stringify(o) + '\n');
    await this.#initialize();
  }
  async #initialize() {
    this.initResult = await this.request('initialize', {
      clientInfo: { name: 'codex_dispatch', title: 'codex-dispatch (Claude Code skill)', version: '1.0.0' },
      capabilities: {
        experimentalApi: true,
        // Keep the stream lean: only authoritative item/completed events are needed for summaries.
        optOutNotificationMethods: this.verbose ? [] : [
          'item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta',
          'item/reasoning/summaryPartAdded', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta',
          'item/plan/delta', 'thread/realtime/transcript/delta', 'thread/realtime/outputAudio/delta',
        ],
      },
    }, 15000);
    this.sendRaw({ jsonrpc: '2.0', method: 'initialized' });
  }
  #log(kind, data) { if (this.logStream) this.logStream.write(JSON.stringify({ t: Date.now(), kind, data }) + '\n'); }
  #onLine(line) {
    let msg; try { msg = JSON.parse(line); } catch { this.#log('garbage', line); return; }
    this.#log('in', msg);
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id); if (!p) return;
      this.pending.delete(msg.id); clearTimeout(p.timer);
      msg.error ? p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpc: msg.error })) : p.resolve(msg.result);
    } else if (msg.id !== undefined && msg.method) {
      Promise.resolve(this.serverRequestHandler ? this.serverRequestHandler(msg) : null)
        .then((result) => { if (result !== DEFER) this.sendRaw({ jsonrpc: '2.0', id: msg.id, result: result ?? {} }); })
        .catch((e) => this.sendRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(e.message || e) } }));
    } else if (msg.method) {
      for (const l of this.listeners) l(msg);
    }
  }
  #onClose() {
    if (this.closed) return; this.closed = true;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('app-server connection closed')); }
    this.pending.clear();
    for (const l of this.listeners) l({ method: '__closed' });
  }
  #kill() { try { this.child?.kill(); } catch {} this.child = null; this.closed = false; this.pending.clear(); }
  request(method, params = {}, timeoutMs = 120000) {
    const id = this.nextId++;
    const msg = { jsonrpc: '2.0', id, method, params };
    this.#log('out', msg);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw(msg);
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  close() { try { this.ws?.close(); } catch {} setTimeout(() => { try { this.child?.stdin.end(); this.child?.kill(); } catch {} }, 50); }
}

// ---------------------------------------------------------------- approvals (server -> client requests)
const DEFER = Symbol('defer');

const ASK_TOOL = {
  type: 'function',
  name: 'ask_claude',
  description: 'Ask Claude (the orchestrating agent who owns the requirements, the API contract and the backend) a question and wait for the answer. ' +
    'Use it for ambiguous requirements, product decisions not covered by the spec, or API contract problems, instead of guessing. ' +
    'Ask one concise, self-contained question; include the options you are considering.',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question, self-contained.' },
      context: { type: 'string', description: 'Optional: relevant file paths, snippets, or options considered.' },
    },
    required: ['question'],
    additionalProperties: false,
  },
};

function threadLabel(threadId) {
  const j = readJobs().reverse().find((x) => x.threadId === threadId);
  return j?.name || threadId;
}

async function handleAsk(req, askTimeoutSec) {
  const { callId, threadId, arguments: a = {} } = req.params || {};
  const id = String(callId || randomBytes(6).toString('hex')).replace(/[^\w.-]/g, '_');
  fs.mkdirSync(ASK_DIR, { recursive: true });
  const qf = path.join(ASK_DIR, `${id}.question.json`), af = path.join(ASK_DIR, `${id}.answer.txt`);
  fs.writeFileSync(qf, JSON.stringify({ id, threadId, thread: threadLabel(threadId), ...a, at: new Date().toISOString() }, null, 2));
  emitEvent('ASK', { thread: threadLabel(threadId), id, question: clip(a.question, 1000), context: a.context ? clip(a.context, 600) : undefined });
  const deadline = Date.now() + askTimeoutSec * 1000;
  while (Date.now() < deadline) {
    if (fs.existsSync(af)) {
      const text = fs.readFileSync(af, 'utf8').trim();
      emitEvent('ANSWERED', { thread: threadLabel(threadId), id });
      return { success: true, contentItems: [{ type: 'inputText', text: text || '(empty answer)' }] };
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  emitEvent('ASK_TIMEOUT', { thread: threadLabel(threadId), id });
  return { success: false, contentItems: [{ type: 'inputText', text: 'Claude did not answer in time. Proceed with your best assumption and list it explicitly under "Assumptions" in your final report.' }] };
}
function makeApprovalHandler(mode, askTimeoutSec = 900) {
  // mode: 'deny' (default, safe) | 'allow' | 'defer' (never answer; a human approves in the attached TUI)
  const allow = mode === 'allow';
  return (req) => {
    const m = req.method;
    if (m === 'item/tool/call') {
      if (req.params?.tool === 'ask_claude') return handleAsk(req, askTimeoutSec);
      return { success: false, contentItems: [{ type: 'inputText', text: `unknown tool ${req.params?.tool}` }] };
    }
    if (mode === 'defer' && m !== 'item/tool/call') {
      err(`[approval] ${m} waiting for a human in the Codex TUI (codex-dispatch watch)`);
      return DEFER;
    }
    err(`[approval] ${m} -> ${allow ? 'accept' : 'decline'} ${clip(JSON.stringify(req.params?.command ?? req.params?.reason ?? ''), 120)}`);
    switch (m) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: allow ? 'accept' : 'decline' };
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { decision: allow ? 'approved' : 'denied' };
      case 'item/permissions/requestApproval':
        return { permissions: allow ? (req.params?.permissions ?? {}) : {}, scope: 'turn' };
      case 'item/tool/requestUserInput':
        return { answers: {} };
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null };
      default:
        throw new Error(`codex-dispatch cannot handle server request ${m}`);
    }
  };
}

// ---------------------------------------------------------------- jobs registry
function recordJob(job) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.appendFileSync(JOBS_FILE, JSON.stringify({ ...job, at: new Date().toISOString() }) + '\n');
}
function readJobs() {
  if (!fs.existsSync(JOBS_FILE)) return [];
  return fs.readFileSync(JOBS_FILE, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function findJob(threadId) { return readJobs().reverse().find((j) => j.threadId === threadId); }
function resolveThread(ref) {
  const jobs = readJobs();
  if (!ref || ref === true || ref === 'last') {
    if (!jobs.length) die('no dispatched jobs recorded; pass --thread <id|name>');
    return jobs[jobs.length - 1].threadId;
  }
  if (UUID_RE.test(ref)) return ref;
  const byName = jobs.reverse().find((j) => j.name === ref);
  if (byName) return byName.threadId;
  die(`unknown thread "${ref}" (not a UUID and no dispatched job with that --name)`);
}

// ---------------------------------------------------------------- TUI watcher
function shq(s) { return /^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${String(s).replace(/"/g, '\\"')}"`; }
function openWatcher(threadId, cwd, transport) {
  const args = ['resume', threadId];
  if (transport === 'stdio') {
    err('[watch] thread lives in a private app-server; TUI cannot attach. Use the daemon transport for live view.');
    return false;
  }
  args.push('--remote', 'unix://'); // attach explicitly to the shared daemon (never an embedded server)
  void cwd;
  const cmdline = [CODEX, ...args].map(shq).join(' ');
  const tryRun = (bin, a) => { const r = spawnSync(bin, a, { stdio: 'ignore', windowsHide: false, shell: false }); return r.status === 0 && !r.error; };
  let ok = false;
  if (process.env.TMUX) ok = tryRun('tmux', ['split-window', '-h', cmdline]);
  else if (IS_WIN) {
    const wt = spawnSync('where', ['wt'], { encoding: 'utf8' });
    if (wt.status === 0) { spawn('wt', ['-w', 'new', '--title', `codex ${threadId.slice(0, 8)}`, CODEX, ...args], { detached: true, stdio: 'ignore' }).unref(); ok = true; }
    else { spawn('cmd.exe', ['/c', 'start', `"codex ${threadId.slice(0, 8)}"`, CODEX, ...args], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref(); ok = true; }
  } else if (process.platform === 'darwin') {
    ok = tryRun('osascript', ['-e', `tell application "Terminal" to do script "${cmdline.replace(/"/g, '\\"')}"`, '-e', 'tell application "Terminal" to activate']);
  } else {
    for (const [bin, pre] of [['x-terminal-emulator', ['-e']], ['gnome-terminal', ['--']], ['konsole', ['-e']], ['xterm', ['-e']]]) {
      const r = spawnSync('which', [bin]); if (r.status === 0) { spawn(bin, [...pre, CODEX, ...args], { detached: true, stdio: 'ignore' }).unref(); ok = true; break; }
    }
  }
  err(ok ? `[watch] opened TUI: ${cmdline}` : `[watch] could not open a terminal automatically; run manually: ${cmdline}`);
  return ok;
}

// ---------------------------------------------------------------- turn streaming
function describeItem(item) {
  switch (item?.type) {
    case 'commandExecution': return `$ ${clip(Array.isArray(item.command) ? item.command.join(' ') : item.command, 160)}  (exit ${item.exitCode ?? '?'}, ${item.status})`;
    case 'fileChange': return `✎ ${(item.changes || []).map((c) => `${c.kind?.type ?? c.kind ?? ''} ${c.path}`).join(', ')} (${item.status})`;
    case 'mcpToolCall': return `⚙ mcp ${item.server}.${item.tool} (${item.status})`;
    case 'dynamicToolCall': return `⚙ tool ${item.tool} (${item.status})`;
    case 'webSearch': return `🔎 ${clip(item.query, 120)}`;
    case 'plan': return `☰ plan: ${clip(item.text, 160)}`;
    case 'agentMessage': return `» ${clip(item.text, 240)}`;
    case 'collabAgentToolCall': return `⇄ subagent ${item.tool} (${item.status})`;
    case 'contextCompaction': return '… context compacted';
    case 'enteredReviewMode': return '◆ review started';
    case 'exitedReviewMode': return '◆ review finished';
    default: return null;
  }
}

function streamTurn(srv, threadId, turnId, { verbose = false, quiet = false, timeoutSec = 0 } = {}) {
  return new Promise((resolve) => {
    const agentMsgs = []; const files = new Set(); let commands = 0; let lastError = null; let timer;
    const finish = (status, turn) => { clearTimeout(timer); off(); resolve({ status, turn, agentMsgs, files: [...files], commands, error: lastError }); };
    if (timeoutSec > 0) timer = setTimeout(() => finish('timeout'), timeoutSec * 1000);
    const off = srv.on((n) => {
      if (n.method === '__closed') return finish('disconnected');
      const p = n.params || {};
      if (p.threadId && p.threadId !== threadId) return;
      switch (n.method) {
        case 'item/agentMessage/delta': if (verbose) process.stderr.write(p.delta); break;
        case 'item/completed': {
          const it = p.item;
          if (it?.type === 'agentMessage' && it.text) agentMsgs.push(it.text);
          if (it?.type === 'commandExecution') commands++;
          if (it?.type === 'fileChange') for (const c of it.changes || []) files.add(c.path);
          const d = describeItem(it); if (d && !quiet) err(d);
          break;
        }
        case 'turn/plan/updated': if (verbose) err(`☰ ${clip(JSON.stringify(p.plan ?? p), 200)}`); break;
        case 'error': lastError = p.error?.message ?? p.message ?? JSON.stringify(p); if (!quiet) err(`✖ ${clip(lastError, 300)}${p.willRetry ? ' (retrying)' : ''}`); break;
        case 'turn/completed': if (!turnId || p.turn?.id === turnId) finish(p.turn?.status ?? 'completed', p.turn); break;
      }
    });
  });
}

function gitChanges(cwd) {
  if (!cwd) return undefined;
  const r = spawnSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return undefined;
  return r.stdout.split('\n').filter(Boolean).slice(0, 50);
}

function summarize(res, threadId, extra = {}) {
  const final = res.agentMsgs.at(-1) ?? '';
  emitEvent('DONE', { thread: threadLabel(threadId), status: res.status, durationMs: res.turn?.durationMs, error: res.turn?.error?.message ?? res.error ?? undefined });
  if (extra.cwd) { const g = gitChanges(extra.cwd); delete extra.cwd; if (g) extra.gitStatus = g; }
  out('===== CODEX RESULT =====');
  out(final || '(no agent message)');
  out('===== META =====');
  out(JSON.stringify({ threadId, turnId: res.turn?.id, status: res.status, durationMs: res.turn?.durationMs, filesChanged: res.files, commandsRun: res.commands, error: res.turn?.error?.message ?? res.error ?? null, ...extra }));
}

// ---------------------------------------------------------------- prompt input
function readPrompt(flags, pos) {
  if (flags['prompt-file']) return fs.readFileSync(flags['prompt-file'], 'utf8');
  if (pos.length && pos[0] !== '-') return pos.join(' ');
  if (!process.stdin.isTTY) { try { const t = fs.readFileSync(0, 'utf8'); if (t.trim()) return t; } catch {} }
  die('missing prompt (positional, --prompt-file, or stdin)');
}

function buildInput(text, flags) {
  const input = [{ type: 'text', text, text_elements: [] }];
  for (const img of [].concat(flags.image || [])) if (typeof img === 'string') input.push({ type: 'localImage', path: path.resolve(img) });
  return input;
}

function turnOverrides(flags, job) {
  const o = {};
  const network = flags.network || job?.network;
  const sandbox = flags.sandbox || job?.sandbox || 'workspace-write';
  if (network) {
    if (sandbox === 'read-only') o.sandboxPolicy = { type: 'readOnly', networkAccess: true };
    else if (sandbox === 'workspace-write') o.sandboxPolicy = { type: 'workspaceWrite', networkAccess: true, writableRoots: [] };
  }
  if (flags.model) o.model = flags.model;
  if (flags.effort) o.effort = flags.effort;
  if (flags['output-schema']) o.outputSchema = JSON.parse(fs.readFileSync(flags['output-schema'], 'utf8'));
  return o;
}

function threadOptions(flags) {
  const cwd = path.resolve(flags.cwd || flags.C || process.cwd());
  const o = { cwd, sandbox: flags.sandbox || 'workspace-write', approvalPolicy: flags.approval || 'never' };
  if (flags.model) o.model = flags.model;
  if (flags.instructions) o.developerInstructions = flags.instructions;
  if (flags.ephemeral) o.ephemeral = true;
  if (flags.ask) {
    o.dynamicTools = [ASK_TOOL];
    o.developerInstructions = [o.developerInstructions,
      'You are working with Claude, an orchestrating agent that owns the requirements, the API contract and the backend. ' +
      'When something is ambiguous or the contract seems wrong, call the ask_claude tool instead of guessing. Do not edit files outside your assigned area.'].filter(Boolean).join('\n\n');
  }
  return o;
}

function openLog(name) { fs.mkdirSync(LOG_DIR, { recursive: true }); const f = path.join(LOG_DIR, `${name}.jsonl`); return { f, s: fs.createWriteStream(f, { flags: 'a' }) }; }

async function connect(flags, logName = `session-${Date.now()}`) {
  const { f, s } = openLog(logName);
  const srv = new AppServer({ transport: flags.transport || 'auto', log: s, verbose: !!flags.verbose });
  await srv.connect();
  srv.serverRequestHandler = makeApprovalHandler(flags.approve || 'deny', Number(flags['ask-timeout'] || 900));
  srv.logFile = f;
  return srv;
}

// ---------------------------------------------------------------- commands
async function cmdRun(flags, pos) {
  const prompt = readPrompt(flags, pos);
  const srv = await connect(flags);
  const t = await srv.request('thread/start', threadOptions(flags));
  const threadId = t.thread.id;
  if (flags.name) await srv.request('thread/name/set', { threadId, name: String(flags.name) }).catch(() => {});
  recordJob({ threadId, cwd: threadOptions(flags).cwd, transport: srv.transport, prompt: clip(prompt, 160), name: flags.name, sandbox: flags.sandbox || 'workspace-write', network: !!flags.network, ask: !!flags.ask });
  err(`[codex-dispatch] thread ${threadId} (transport=${srv.transport}, sandbox=${flags.sandbox || 'workspace-write'}, log=${srv.logFile})`);
  const done = streamTurn(srv, threadId, null, { verbose: !!flags.verbose, quiet: !!flags.quiet, timeoutSec: Number(flags.timeout || 0) });
  const turn = await srv.request('turn/start', { threadId, input: buildInput(prompt, flags), ...turnOverrides(flags) });
  err(`[codex-dispatch] turn ${turn.turn.id} started`);
  emitEvent('START', { thread: flags.name || threadId, threadId, turnId: turn.turn.id });
  // Open the TUI after turn/start: the rollout exists by then, so `codex resume <id>` can attach mid-turn.
  if (flags.watch) openWatcher(threadId, threadOptions(flags).cwd, srv.transport);
  if (flags.detach) {
    if (srv.transport !== 'daemon') die('--detach requires the daemon transport');
    out(JSON.stringify({ threadId, turnId: turn.turn.id, status: 'inProgress', detached: true }));
    srv.close(); return;
  }
  const res = await done;
  if (res.status === 'timeout') { await srv.request('turn/interrupt', { threadId, turnId: turn.turn.id }).catch(() => {}); }
  summarize(res, threadId, { cwd: threadOptions(flags).cwd });
  srv.close();
  process.exitCode = res.status === 'completed' ? 0 : 2;
}

async function cmdContinue(flags, pos) {
  const threadId = resolveThread(flags.thread);
  const prompt = readPrompt(flags, pos);
  const srv = await connect(flags);
  const r = await srv.request('thread/resume', { threadId, excludeTurns: true, ...(flags.sandbox ? { sandbox: flags.sandbox } : {}), ...(flags.approval ? { approvalPolicy: flags.approval } : {}) });
  if (flags.watch) openWatcher(threadId, r.cwd, srv.transport);
  const busy = r.thread?.status?.type === 'active';
  const done = streamTurn(srv, threadId, null, { verbose: !!flags.verbose, quiet: !!flags.quiet, timeoutSec: Number(flags.timeout || 0) });
  const lastTurn = busy ? (await srv.request('thread/read', { threadId, includeTurns: true })).thread.turns?.at(-1) : null;
  if (busy && lastTurn?.status === 'inProgress' && !flags.queue) {
    // A turn is running: steer it (inject the message into the active turn).
    await srv.request('turn/steer', { threadId, expectedTurnId: lastTurn.id, input: buildInput(prompt, flags) });
    err(`[codex-dispatch] steered active turn ${lastTurn.id}`);
    if (flags.detach) { out(JSON.stringify({ threadId, turnId: lastTurn.id, status: 'inProgress', steered: true })); srv.close(); return; }
  } else {
    const turn = await srv.request('turn/start', { threadId, input: buildInput(prompt, flags), ...turnOverrides(flags, findJob(threadId)) });
    err(`[codex-dispatch] turn ${turn.turn.id} started on ${threadId}`);
    emitEvent('START', { thread: threadLabel(threadId), threadId, turnId: turn.turn.id });
    if (flags.detach) { out(JSON.stringify({ threadId, turnId: turn.turn.id, status: 'inProgress', detached: true })); srv.close(); return; }
  }
  const res = await done; summarize(res, threadId, { cwd: r.thread?.cwd ?? r.cwd }); srv.close();
  process.exitCode = res.status === 'completed' ? 0 : 2;
}

async function readThread(srv, threadId) {
  const r = await srv.request('thread/read', { threadId, includeTurns: true });
  return r.thread;
}

function lastTurnSummary(thread) {
  const turns = thread.turns || []; const last = turns.at(-1);
  const items = last?.items || [];
  const msgs = items.filter((i) => i.type === 'agentMessage').map((i) => i.text);
  const files = [...new Set(items.filter((i) => i.type === 'fileChange').flatMap((i) => (i.changes || []).map((c) => c.path)))];
  return { last, final: msgs.at(-1) ?? '', files, commands: items.filter((i) => i.type === 'commandExecution').length };
}

async function cmdStatus(flags) {
  const threadId = resolveThread(flags.thread);
  const srv = await connect({ ...flags, transport: flags.transport || 'daemon' });
  const th = await readThread(srv, threadId);
  const s = lastTurnSummary(th);
  out(JSON.stringify({ threadId, name: th.name, cwd: th.cwd, threadStatus: th.status, turns: th.turns?.length ?? 0, lastTurn: s.last ? { id: s.last.id, status: s.last.status, durationMs: s.last.durationMs, error: s.last.error?.message ?? null } : null, filesChanged: s.files, commandsRun: s.commands, lastMessagePreview: clip(s.final, 300) }, null, 2));
  srv.close();
}

async function cmdResult(flags) {
  const threadId = resolveThread(flags.thread);
  const srv = await connect({ ...flags, transport: flags.transport || 'daemon' });
  const th = await readThread(srv, threadId);
  const s = lastTurnSummary(th);
  out('===== CODEX RESULT =====');
  out(s.final || '(no agent message yet)');
  out('===== META =====');
  out(JSON.stringify({ threadId, turnId: s.last?.id, status: s.last?.status, filesChanged: s.files, commandsRun: s.commands }));
  srv.close();
}

async function cmdWait(flags) {
  const threadId = resolveThread(flags.thread);
  const srv = await connect({ ...flags, transport: flags.transport || 'daemon' });
  const done = streamTurn(srv, threadId, null, { verbose: !!flags.verbose, quiet: !!flags.quiet, timeoutSec: Number(flags.timeout || 0) });
  const r = await srv.request('thread/resume', { threadId, excludeTurns: true });
  const th = await readThread(srv, threadId);
  const last = th.turns?.at(-1);
  if (r.thread?.status?.type !== 'active' && last?.status !== 'inProgress') {
    const s = lastTurnSummary(th);
    summarize({ status: last?.status ?? 'none', turn: last, agentMsgs: [s.final], files: s.files, commands: s.commands }, threadId);
    srv.close(); return;
  }
  const res = await done;
  if (!res.agentMsgs.length) { const s = lastTurnSummary(await readThread(srv, threadId)); res.agentMsgs.push(s.final); res.files = s.files; }
  summarize(res, threadId, { cwd: th.cwd }); srv.close();
  process.exitCode = res.status === 'completed' ? 0 : 2;
}

async function cmdCancel(flags) {
  const threadId = resolveThread(flags.thread);
  const srv = await connect({ ...flags, transport: flags.transport || 'daemon' });
  const th = await readThread(srv, threadId);
  const last = th.turns?.at(-1);
  if (!last || last.status !== 'inProgress') { out(JSON.stringify({ threadId, cancelled: false, reason: 'no turn in progress' })); srv.close(); return; }
  await srv.request('turn/interrupt', { threadId, turnId: last.id });
  out(JSON.stringify({ threadId, turnId: last.id, cancelled: true }));
  srv.close();
}

async function cmdReview(flags) {
  const srv = await connect(flags);
  const t = await srv.request('thread/start', { ...threadOptions(flags), sandbox: 'read-only' });
  const threadId = t.thread.id;
  recordJob({ threadId, cwd: t.cwd, transport: srv.transport, prompt: '[review]', name: flags.name });
  err(`[codex-dispatch] review thread ${threadId}`);
  if (flags.watch) openWatcher(threadId, threadOptions(flags).cwd, srv.transport);
  let target = { type: 'uncommittedChanges' };
  if (flags.base) target = { type: 'baseBranch', branch: flags.base };
  if (flags.commit) target = { type: 'commit', sha: flags.commit };
  if (flags.instructions && !flags.base && !flags.commit) target = { type: 'custom', instructions: flags.instructions };
  const done = streamTurn(srv, threadId, null, { verbose: !!flags.verbose, quiet: !!flags.quiet, timeoutSec: Number(flags.timeout || 0) });
  await srv.request('review/start', { threadId, target });
  const res = await done; summarize(res, threadId, { cwd: threadOptions(flags).cwd }); srv.close();
  process.exitCode = res.status === 'completed' ? 0 : 2;
}

async function cmdList(flags) {
  const jobs = readJobs().slice(-Number(flags.limit || 10));
  let loaded = new Set();
  try { const srv = await connect({ ...flags, transport: 'daemon' }); loaded = new Set((await srv.request('thread/loaded/list', {})).data || []); srv.close(); } catch {}
  for (const j of jobs.reverse()) out(JSON.stringify({ threadId: j.threadId, at: j.at, loaded: loaded.has(j.threadId), name: j.name, cwd: j.cwd, prompt: j.prompt }));
}

async function cmdWatch(flags) {
  const threadId = resolveThread(flags.thread);
  const job = readJobs().reverse().find((j) => j.threadId === threadId);
  openWatcher(threadId, flags.cwd || job?.cwd, 'daemon');
}

async function cmdAnswer(flags, pos) {
  const id = flags.id || die('missing --id <askId> (see the [ASK] event or `asks`)');
  const qf = path.join(ASK_DIR, `${id}.question.json`);
  if (!fs.existsSync(qf)) die(`no pending question ${id}`);
  const text = flags['answer-file'] ? fs.readFileSync(flags['answer-file'], 'utf8') : (pos.length ? pos.join(' ') : readPrompt({}, []));
  fs.writeFileSync(path.join(ASK_DIR, `${id}.answer.txt`), text);
  out(JSON.stringify({ id, answered: true }));
}

async function cmdAsks(flags) {
  if (!fs.existsSync(ASK_DIR)) return;
  for (const f of fs.readdirSync(ASK_DIR).filter((x) => x.endsWith('.question.json'))) {
    const q = JSON.parse(fs.readFileSync(path.join(ASK_DIR, f), 'utf8'));
    const answered = fs.existsSync(path.join(ASK_DIR, `${q.id}.answer.txt`));
    if (!answered || flags.all) out(JSON.stringify({ id: q.id, thread: q.thread, answered, question: q.question, context: q.context }));
  }
}

async function cmdEvents(flags) {
  // Print new event lines ([START]/[ASK]/[ANSWERED]/[DONE]...) as they are appended. Designed for Claude Code's Monitor tool.
  fs.mkdirSync(STATE_DIR, { recursive: true });
  if (!fs.existsSync(EVENTS_FILE)) fs.writeFileSync(EVENTS_FILE, '');
  let pos = flags.all ? 0 : fs.statSync(EVENTS_FILE).size; let carry = '';
  const pump = () => {
    const size = fs.statSync(EVENTS_FILE).size;
    if (size < pos) pos = 0;
    if (size > pos) {
      const fd = fs.openSync(EVENTS_FILE, 'r'); const b = Buffer.alloc(size - pos);
      fs.readSync(fd, b, 0, b.length, pos); fs.closeSync(fd); pos = size;
      const lines = (carry + b.toString('utf8')).split('\n'); carry = lines.pop();
      for (const l of lines) if (l && (!flags.thread || l.includes(`thread="${flags.thread}"`))) out(l);
    }
  };
  pump();
  if (!flags.follow) return;
  setInterval(pump, 500);
  await new Promise(() => {});
}

async function cmdDoctor() {
  const v = spawnSync(CODEX, ['--version'], { encoding: 'utf8' });
  out('codex:', v.status === 0 ? v.stdout.trim() : 'NOT FOUND');
  const d = spawnSync(CODEX, ['app-server', 'daemon', 'version'], { encoding: 'utf8' });
  out('daemon:', clip(d.stdout || d.stderr, 400));
  try { const srv = await connect({ transport: 'auto' }); out('transport:', srv.transport, '| initialize:', clip(JSON.stringify(srv.initResult), 200)); srv.close(); }
  catch (e) { out('connect failed:', e.message); process.exitCode = 1; }
}

const HELP = `codex-dispatch <command> [options]

Commands:
  run [prompt]          Start a new Codex thread + turn, stream progress (stderr), print result (stdout)
  continue [prompt]     Send a follow-up to an existing thread (--thread ID|last); steers if a turn is running
  review                Codex code review (uncommitted | --base BRANCH | --commit SHA | --instructions TEXT)
  status                Thread status + last turn summary (JSON)
  wait                  Attach to a running thread and block until its turn completes
  result                Print the final agent message of the last turn
  cancel                Interrupt the in-progress turn
  watch                 Open a Codex TUI attached live to the thread (new terminal window / tmux split)
  list                  Recently dispatched jobs
  events [--follow]     Event feed (START/ASK/ANSWERED/DONE); --follow for Monitor, --thread NAME to filter
  asks [--all]          Pending ask_claude questions from Codex
  answer --id ID [text] Answer a question (text / --answer-file F / stdin); the waiting turn resumes
  doctor                Check codex / daemon / protocol connectivity

Common options:
  --cwd DIR             Working directory for the thread (default: current dir)
  --sandbox MODE        read-only | workspace-write (default) | danger-full-access
  --approval POLICY     never (default) | on-request | untrusted
  --approve deny|allow|defer  How to answer approval requests (default deny; defer = human answers in TUI)
  --model M  --effort low|medium|high|xhigh
  --prompt-file F       Read prompt from file (or pipe on stdin)
  --image PATH          Attach local image
  --output-schema F     JSON schema file for structured final output
  --instructions TEXT   Developer instructions for the thread
  --name NAME           Name the thread (visible in codex resume / agents)
  --watch               Also open the live TUI for this thread
  --ask                 Give Codex an ask_claude tool; questions appear as [ASK] lines in
                        ~/.codex-dispatch/events.log (watch it with Monitor), reply with "answer"
  --ask-timeout SEC     How long a question waits for an answer (default 900)
  --network             Allow network access inside the sandbox (e.g. to call a local backend)
  --detach              Return right after the turn starts (daemon only); poll with status/wait/result
  --timeout SEC         Interrupt the turn after SEC seconds
  --verbose / --quiet   Stream agent deltas / suppress progress lines
  --transport auto|daemon|stdio
  --thread ID|NAME|last Target thread: UUID, a --name given at run, or last (default)
`;

const { flags, pos } = parseArgs(process.argv.slice(2));
const cmd = pos.shift();
const table = { events: cmdEvents, answer: cmdAnswer, asks: cmdAsks, run: cmdRun, continue: cmdContinue, review: cmdReview, status: cmdStatus, wait: cmdWait, result: cmdResult, cancel: cmdCancel, watch: cmdWatch, list: cmdList, doctor: cmdDoctor };
if (!cmd || flags.help || !table[cmd]) { out(HELP); process.exit(cmd && !table[cmd] ? 1 : 0); }
table[cmd](flags, pos).catch((e) => { err('codex-dispatch: ' + (e.rpc ? `${e.message} ${JSON.stringify(e.rpc.data ?? '')}` : e.stack || e.message)); process.exit(1); });
