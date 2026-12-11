# Claude Code skills & plugins

Personal extensions for [Claude Code](https://claude.com/claude-code).

**Skills** (`skills/`, installed with `install.mjs`):

| Skill | What it does |
|---|---|
| [codex-dispatch](skills/codex-dispatch/) | Delegate tasks to OpenAI Codex over the app-server protocol: run / continue / review, background jobs, live viewing in the Codex TUI, and a channel for Codex to ask Claude questions |
| [playwright-cli-skill](skills/playwright-cli-skill/) | Token-efficient browser automation and e2e testing with Microsoft's [playwright-cli](https://www.npmjs.com/package/@playwright/cli) |
| [cn-search](skills/cn-search/) | Chinese-language web search (Tencent Yuanbao Search + Bocha) with compact output |
| [ide-index-mcp](skills/ide-index-mcp/) | Usage guide for the JetBrains Index MCP tools (semantic navigation, refactors, diagnostics) |
| [jetbrains-debugger](skills/jetbrains-debugger/) | Usage guide for the JetBrains Debugger MCP tools (breakpoints, stepping, evaluate) |

**Plugins** (`plugins/`, installed through this repo's marketplace):

| Plugin | What it does |
|---|---|
| [astral-local](plugins/astral-local/) | Astral's uv, ruff and ty skills, plus `ty server` registered as the Python language server (diagnostics and navigation for `.py`/`.pyi`) |
| [shellcheck-hook](plugins/shellcheck-hook/) | After Claude writes or edits a `.sh`/`.bash` file, runs `shellcheck` and feeds any findings back so Claude fixes them. Silent (no tokens) when the file is clean or `shellcheck` is not installed |

## Install

**Skills:**

```bash
git clone https://github.com/LarrySha/skills && cd skills
node install.mjs                  # copy every skill to ~/.claude/skills, then run setup/self-checks (asks before installing anything)
node install.mjs codex-dispatch   # install selected skills only
node install.mjs --dry-run        # preview without writing
```

**Plugins:**

```bash
claude plugin marketplace add LarrySha/skills
claude plugin install astral-local@custom
claude plugin install shellcheck-hook@custom
```

Manage them later with `/plugin`, or `claude plugin disable|enable|uninstall <name>@custom`.

**Requirements:** Node ≥ 18. codex-dispatch needs codex-cli ≥ 0.154 (tested on 0.172). playwright-cli-skill needs `@playwright/cli` (tested on 0.1.25); setup asks before installing it. astral-local's LSP needs `ty` on PATH; shellcheck-hook needs `shellcheck` on PATH.

**Tested on** Windows 11, codex-cli 0.172, Node 26. The macOS/Linux terminal launchers (Terminal.app, tmux, x-terminal-emulator) and Chromium auto-install are implemented but untested.

---

## codex-dispatch

### Architecture

```
Claude Code ──Bash──> codex-dispatch.mjs ──stdio──> codex app-server proxy
                                                       │  (WebSocket over Unix socket)
                                                       ▼
                                   shared app-server daemon (~/.codex/app-server-control/*.sock)
                                                       ▲
                          codex resume <threadId> --remote unix://   ← user's TUI, live on the same thread
```

- **Shared daemon:**
  - Threads live in the daemon and keep running after the client disconnects (`--detach`); reattach any time.
  - Several clients can subscribe to one thread, so the TUI shows Claude's dispatched work live and the user can type into it.
  - When the daemon is unavailable (e.g. from an elevated terminal), it falls back to a private stdio `codex app-server`; the TUI can't attach in that case.
- **Zero dependencies:** implements the WebSocket handshake and framing itself (`codex app-server proxy` only forwards raw bytes).
- **Safe defaults:** `workspace-write` sandbox (Codex writes only inside cwd), `approvalPolicy: never`, and any approval request that still arrives is declined. Use `--approve defer` to approve by hand in the TUI.

### Compared with alternatives

| Approach | Limitation |
|---|---|
| `codex exec --json` | One-shot subprocess; no other client can attach or steer mid-run |
| `codex mcp-server` | Removed in 0.154 |
| openai/codex-plugin-cc | Private broker + stdio app-server; the TUI can't attach live |
| **codex-dispatch** | Shared daemon: persistent, detachable, steerable, live TUI, Codex can ask Claude |

### Common commands

```bash
CD="node ~/.claude/skills/codex-dispatch/scripts/codex-dispatch.mjs"
$CD run --cwd ./repo --name fix-auth "Fix the failing tests in tests/auth.test.ts and run them to verify"
$CD run --cwd ./repo --watch --prompt-file task.md          # also open a live TUI
$CD run --detach ... && $CD status --thread last && $CD wait --thread last
$CD continue --thread fix-auth "Add a regression test"      # steers the current turn if one is running
$CD review --cwd ./repo --base main
$CD cancel --thread last
```

### Codex asks Claude (`--ask`)

`--ask` registers a dynamic tool `ask_claude` on the thread:

1. When Codex calls it, the script appends an `[ASK]` line to `~/.codex-dispatch/events.log` and Codex waits.
2. Claude watches `$CD events --follow` with Monitor and replies with `$CD answer --id <id> "..."`.
3. Codex continues with the answer. On timeout it proceeds on its own assumptions and lists them in its report.

The full collaboration pattern (contract first, parallel work, triage integration bugs by owner, only Claude commits) is in [SKILL.md](skills/codex-dispatch/SKILL.md); protocol details are in [references/protocol.md](skills/codex-dispatch/references/protocol.md).

### Notes

- Some app-server fields (e.g. `dynamicTools`) are marked experimental and may change between Codex versions. Check the current protocol with `codex app-server generate-json-schema --experimental --out DIR`.
- On Windows, the daemon must be started or attached from a **non-elevated** terminal.

---

## playwright-cli-skill

An image costs about w×h/750 tokens in context, so a 1280×720 screenshot is ~1.2k. playwright-cli suits agents well:

- The browser session stays open between commands.
- Each command returns only the URL, title and a link to a snapshot file.
- `find` greps the page like text, or snapshot a single element when you need content.
- Elements are addressed by short refs such as `e15`.

Measured: open, find, fill + submit, snapshot and console — five commands — produce about **350 tokens** of output in total.

| Item | Default |
|---|---|
| Browser | Google Chrome first (standard, per-user or Scoop install), then a system browser (Edge, or Chromium on Linux); otherwise it **asks you** and never installs on its own |
| Browser data | **Isolated**: each session uses a temporary in-memory profile deleted on close; your real browser's cookies, logins and history are never read or written |
| Output | No generated-code blocks, warning-level console, absolute file links, artifacts in `<tmp>/playwright-cli-skill` |
| Viewport & timeouts | Headless, 1280×720, reduced motion; 5 s action / 15 s navigation timeouts |

Config is merged into `~/.playwright/cli.config.json`; the previous file is kept as `.bak`.

**Repeatable tests** run with `run-code` inside the open session: no npm install, no browser relaunch. Template: [templates/test.js](skills/playwright-cli-skill/templates/test.js).

```bash
playwright-cli open http://127.0.0.1:8787/
playwright-cli --raw run-code --filename=e2e/app.test.js | jq -r .    # prints PASS/FAIL and "N/M passed"; exits 1 on failure
```

## License

[MIT](LICENSE)
