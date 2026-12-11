#!/usr/bin/env node
// Install the skills in ./skills into Claude Code's skills directory.
//
//   node install.mjs                          # install every skill under ./skills
//   node install.mjs codex-dispatch           # install selected skills only
//   node install.mjs --dry-run
//
// Respects CLAUDE_CONFIG_DIR (default ~/.claude). Zero dependencies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const wanted = args.filter((a) => !a.startsWith('--'));
const skillsSrc = path.join(here, 'skills');
const skillsDst = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'skills');

const all = fs.readdirSync(skillsSrc).filter((d) => fs.existsSync(path.join(skillsSrc, d, 'SKILL.md')));
const unknown = wanted.filter((w) => !all.includes(w));
if (unknown.length) { console.error(`unknown skill(s): ${unknown.join(', ')}; available: ${all.join(', ')}`); process.exit(1); }

for (const name of wanted.length ? wanted : all) {
  const dst = path.join(skillsDst, name);
  console.log(`${name} -> ${dst}`);
  if (dry) continue;
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(path.join(skillsSrc, name), dst, { recursive: true, force: true });

  if (name === 'playwright-cli-skill') {
    const r = spawnSync(process.execPath, [path.join(dst, 'scripts', 'setup.mjs')], { stdio: 'inherit' });
    if (r.status === 3 || r.status === 4) console.log('  -> needs your decision (see above), then re-run: node ' + path.join(dst, 'scripts', 'setup.mjs') + ' --install-browser | --install-cli');
    else if (r.status !== 0) console.log('  playwright-cli-skill setup failed; re-run: node ' + path.join(dst, 'scripts', 'setup.mjs'));
  }
  if (name === 'codex-dispatch') {
    const r = spawnSync(process.execPath, [path.join(dst, 'scripts', 'codex-dispatch.mjs'), 'doctor'], { encoding: 'utf8' });
    const first = (r.stdout || '').split('\n')[0];
    console.log(r.status === 0 ? `  ${first}` : `  WARNING: doctor failed (need codex-cli >= 0.154 on PATH)\n  ${(r.stdout || r.stderr || '').trim().split('\n').join('\n  ')}`);
  }
}
console.log(dry ? '(dry run, nothing written)' : 'done. Restart Claude Code or start a new session to pick up new skills.');
