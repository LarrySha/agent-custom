#!/usr/bin/env node
// playwright-cli-skill setup (idempotent): verify playwright-cli, pick a browser, write token-efficient defaults to the
// global playwright-cli config (~/.playwright/cli.config.json, merged + backed up), smoke test.
// Browser data is always isolated: in-memory temporary profile, never the user's real browser profile.
//
//   node setup.mjs                    detect browser (Chrome > system browser), write config, smoke test
//   node setup.mjs --check            verify only
//   node setup.mjs --browser=<chrome|msedge|chromium|/path/to/exe>   force a browser
//   node setup.mjs --install-browser  only after the user agreed: install Playwright's Chromium
//   node setup.mjs --install-cli      only after the user agreed: install @playwright/cli globally
//
// Exit codes: 0 ok · 1 error · 3 NEED_BROWSER (ask the user) · 4 NEED_CLI (ask the user)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const browserArg = (args.find((a) => a.startsWith('--browser=')) || '').slice(10);
const isWin = process.platform === 'win32', isMac = process.platform === 'darwin';
const cfgFile = path.join(os.homedir(), '.playwright', 'cli.config.json');
const fwd = (p) => p.replace(/\\/g, '/');
const ok = (m) => console.log('ok   ' + m);
const info = (m) => console.log('...  ' + m);
const exists = (p) => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } };

// Run a command without a shell (so URLs with & < > survive); fall back to the shell for .cmd shims (npm on Windows).
function run(cmd, a, opts = {}) {
  let r = spawnSync(cmd, a, { encoding: 'utf8', windowsHide: true, ...opts });
  if (r.error?.code === 'ENOENT' && isWin) {
    const q = (s) => /^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
    r = spawnSync([cmd, ...a].map(q).join(' '), { encoding: 'utf8', windowsHide: true, shell: true, ...opts });
  }
  return r;
}
const has = (cmd) => run(cmd, ['--version']).status === 0;
// `playwright-cli open` starts a daemon that inherits stdio; capture through a file so we never wait on a pipe.
function cli(a) {
  const f = path.join(os.tmpdir(), `pwl-setup-${process.pid}.out`);
  const fd = fs.openSync(f, 'w');
  const r = run('playwright-cli', a, { stdio: ['ignore', fd, fd], encoding: undefined });
  fs.closeSync(fd);
  const out = fs.readFileSync(f, 'utf8'); fs.rmSync(f, { force: true });
  return { status: r.status, out };
}

// ---------- 1. playwright-cli
if (has('playwright-cli')) ok(`playwright-cli ${run('playwright-cli', ['--version']).stdout.trim()}`);
else if (flag('--install-cli')) {
  const [pm, a] = has('bun') ? ['bun', ['add', '-g', '@playwright/cli@latest']] : ['npm', ['install', '-g', '@playwright/cli@latest']];
  info(`installing: ${pm} ${a.join(' ')}`);
  if (run(pm, a, { stdio: 'inherit' }).status !== 0 || !has('playwright-cli')) { console.log('FAIL could not install @playwright/cli'); process.exit(1); }
  ok('playwright-cli installed');
} else {
  console.log('NEED_CLI playwright-cli is not installed. Ask the user; if they agree run: node setup.mjs --install-cli');
  process.exit(4);
}

// ---------- 2. browser: Chrome first, then the system browser; otherwise ask before installing anything
function chromeCandidates() {
  if (isWin) {
    const la = process.env.LOCALAPPDATA || '';
    const pf = [process.env.ProgramFiles || 'C:/Program Files', process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)'];
    const scoopShim = run('where', ['scoop']).stdout?.split(/\r?\n/)[0];
    const scoopRoots = [process.env.SCOOP, path.join(os.homedir(), 'scoop'), process.env.SCOOP_GLOBAL, 'C:/ProgramData/scoop',
      scoopShim && path.resolve(path.dirname(scoopShim), '..')].filter(Boolean);
    return [path.join(la, 'Google/Chrome/Application/chrome.exe'), ...pf.map((p) => path.join(p, 'Google/Chrome/Application/chrome.exe')),
      ...scoopRoots.map((r) => path.join(r, 'apps/googlechrome/current/chrome.exe'))];
  }
  if (isMac) return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')];
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
}
function systemCandidates() { // Chromium-based system browsers Playwright can drive (Safari/Firefox system installs cannot be used)
  if (isWin) return [process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', process.env.ProgramFiles || 'C:/Program Files'].map((p) => path.join(p, 'Microsoft/Edge/Application/msedge.exe'));
  if (isMac) return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  return ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
}
function pickBrowser() {
  if (['chrome', 'msedge'].includes(browserArg)) return { channel: browserArg, label: browserArg };
  if (browserArg === 'chromium') return { label: 'Playwright Chromium' };
  if (browserArg) return exists(browserArg) ? { executablePath: fwd(browserArg), label: browserArg } : null;
  const chrome = chromeCandidates().find(exists);
  if (chrome) return { executablePath: fwd(chrome), label: `Chrome  ${chrome}` };
  const sys = systemCandidates().find(exists);
  if (sys) return { executablePath: fwd(sys), label: `system browser  ${sys}` };
  return null;
}

let cfg = {};
if (fs.existsSync(cfgFile)) { try { cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { console.log(`FAIL ${cfgFile} is not valid JSON`); process.exit(1); } }

if (flag('--check')) {
  if (!fs.existsSync(cfgFile)) { console.log(`FAIL ${cfgFile} missing; run setup without --check`); process.exit(1); }
  const exe = cfg.browser?.launchOptions?.executablePath;
  if (exe && !exists(exe)) { console.log(`FAIL configured browser no longer exists: ${exe}; re-run setup`); process.exit(1); }
  if (cfg.browser?.isolated !== true) console.log('WARN browser.isolated is not true in the config');
  ok(`config ${cfgFile}`);
} else {
  let b = pickBrowser();
  if (!b && flag('--install-browser')) {
    info('installing Playwright Chromium (playwright-cli install-browser chromium)');
    if (run('playwright-cli', ['install-browser', 'chromium'], { stdio: 'inherit' }).status !== 0) { console.log('FAIL browser install failed'); process.exit(1); }
    b = { label: 'Playwright Chromium' };
  }
  if (!b) {
    if (browserArg) { console.log(`FAIL browser not found: ${browserArg}`); process.exit(1); }
    console.log('NEED_BROWSER No Google Chrome and no supported system browser (Edge/Chromium) found. Ask the user:\n' +
      '  a) install Google Chrome themselves, then re-run setup; or\n' +
      '  b) let setup install Playwright\'s Chromium (~150 MB): node setup.mjs --install-browser');
    process.exit(3);
  }
  const lean = {
    browser: {
      browserName: 'chromium',
      isolated: true, // in-memory temporary profile per session: never reads or writes the user's browser data
      launchOptions: { headless: true },
      contextOptions: { viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' },
    },
    codegen: 'none',          // no "Ran Playwright code" block in every reply
    console: { level: 'warning' },
    filePaths: 'absolute',    // links stay valid from any cwd
    outputDir: fwd(path.join(os.tmpdir(), 'playwright-cli-skill')), // snapshots/logs never land in project dirs
    outputMaxSize: 50 * 1024 * 1024,
    timeouts: { action: 5000, navigation: 15000 },
  };
  // Merge: user's existing values win, except what setup owns (browser target, isolation).
  const launch = { ...lean.browser.launchOptions, ...(cfg.browser?.launchOptions || {}) };
  delete launch.channel; delete launch.executablePath;
  if (b.channel) launch.channel = b.channel;
  if (b.executablePath) launch.executablePath = b.executablePath;
  const merged = {
    ...lean, ...cfg,
    browser: { ...lean.browser, ...(cfg.browser || {}), isolated: true, launchOptions: launch,
      contextOptions: { ...lean.browser.contextOptions, ...(cfg.browser?.contextOptions || {}) } },
    console: { ...lean.console, ...(cfg.console || {}) },
    timeouts: { ...lean.timeouts, ...(cfg.timeouts || {}) },
  };
  delete merged.browser.userDataDir;
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  if (fs.existsSync(cfgFile)) fs.copyFileSync(cfgFile, cfgFile + '.bak');
  fs.writeFileSync(cfgFile, JSON.stringify(merged, null, 2) + '\n');
  ok(`browser: ${b.label}`);
  ok(`config ${cfgFile}${fs.existsSync(cfgFile + '.bak') ? ' (previous saved as .bak)' : ''}`);
}

// ---------- 3. smoke test in a throwaway session
const S = '-s=pwl-setup';
const o = cli([S, 'open', 'data:text/html,<main><h1>ok</h1></main>']);
const f = cli([S, '--raw', 'find', 'heading']);
cli([S, 'close']);
if (o.status === 0 && /heading "ok"/.test(f.out)) ok('smoke test: open + find + close (isolated in-memory profile)');
else { console.log('FAIL smoke test:\n' + (o.out + f.out).trim().split('\n').slice(0, 8).join('\n')); process.exit(1); }
