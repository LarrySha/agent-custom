---
name: codex-dispatch
description: Delegate coding tasks to OpenAI Codex through the Codex app-server (JSON-RPC over the shared daemon), with optional live viewing in the Codex TUI. Use when the user asks to "让 codex 做/派活给 codex/交给 codex", "ask codex", "codex review", "second opinion from codex", "run this in codex", wants a parallel worker on another task, or asks to watch Codex work live ("实时显示", "在 TUI 里看", "watch codex"). Supports run, follow-up/steer, review, background jobs with status/wait/result/cancel.
---

# codex-dispatch

Drive Codex (`codex` CLI ≥ 0.154, tested on 0.172) from Claude Code via the **app-server protocol**, not `codex exec`.

The script `scripts/codex-dispatch.mjs` has no dependencies. It connects through `codex app-server proxy`, which bridges to the **shared app-server daemon** (WebSocket over `~/.codex/app-server-control/app-server-control.sock`). Threads live in the daemon, so:
- They survive after our client disconnects (`--detach`), and you can poll them later.
- A Codex TUI can attach to the same thread **live** (`codex resume <id> --remote unix://`). The user sees every command and edit in real time, and can type into it too.
- If the daemon cannot be reached (for example from an elevated terminal), the script falls back to a private stdio `codex app-server`. Live TUI viewing is not available in that case.

```bash
CD="node ~/.claude/skills/codex-dispatch/scripts/codex-dispatch.mjs"   # use the full path in calls
```

## Decide the mode first

| User intent | Command |
|---|---|
| Quick task, want the answer now (< ~2 min) | `$CD run --cwd <repo> "<task>"` |
| Long task: keep working while Codex runs | Bash `run_in_background: true` with `$CD run ...`. You are notified when it exits; then read the output. |
| User wants to **watch live in the TUI** | add `--watch` (opens a new Windows Terminal / tmux split / Terminal.app running the attached TUI) |
| Fire-and-forget, check later | `$CD run --detach ...`, then `status` / `wait` / `result` |
| Follow-up on the same Codex thread | `$CD continue --thread <id\|last> "<msg>"` (if a turn is running it **steers** it) |
| Code review by Codex | `$CD review --cwd <repo>` [`--base main` \| `--commit SHA` \| `--instructions "focus on X"`] |
| Stop it | `$CD cancel --thread <id\|last>` |
| Watch an already-running job | `$CD watch --thread <id\|last>` |

`--thread` accepts a UUID, a `--name` given at `run`, or `last` (the default: the most recent job in `~/.codex-dispatch/jobs.jsonl`). When names are reused, the latest job wins.

## New thread vs continue

- **continue** (`--thread <name>`) when you stay on the same line of work and what Codex already knows still helps. Typical cases: one long-lived thread per role (`--name frontend`), follow-ups, contract changes, integration bugs on code Codex wrote.
- **New `run`** in these cases:
  - The task is unrelated.
  - The thread is long, stale, or has drifted.
  - You need a different sandbox or cwd.
  - You want a fresh-eyes `review` of code Codex wrote.
  - You want parallel workers. Give each one its own `--name` and a disjoint directory or worktree.

## Two-way channel: Codex asks Claude (`--ask`)

`--ask` registers a dynamic tool `ask_claude` on the thread. When Codex calls it:
1. The script appends `[ASK] thread=… id=… question=…` to `~/.codex-dispatch/events.log` and blocks that tool call. Codex waits.
2. You answer with `$CD answer --id <id> "text"` (or `--answer-file`, or stdin). Codex gets the text and continues.
3. If nobody answers within `--ask-timeout` (default 900 s), Codex is told to proceed and list its assumptions.

The dispatch process must stay alive while it waits for an answer, so use `run_in_background`, not `--detach`. Arm a Monitor on the event feed so questions wake you while you keep working:
```
Bash(run_in_background): $CD run --name frontend --ask [--watch] --prompt-file task.md
Monitor(command: "$CD events --follow", timeout_ms: 1800000)   # START / ASK / ANSWERED / DONE lines
$CD asks            # full text of pending questions (Monitor lines are truncated)
$CD answer --id <id> <<'EOF' ... EOF
```
Answer as the owner: make the decision and state it as binding. Fix your own side if Codex finds a real inconsistency.

`--network` turns on network access in the sandbox for this turn, and later `continue`s on that thread inherit it. Use it when Codex has to reach a local server (integration testing) or install packages.

## Pattern: Claude builds the backend, Codex builds the frontend (verified)

1. **Contract first (Claude).** Write `api/CONTRACT.md` (or OpenAPI) and commit it. It covers the data model, endpoints, exact error shapes, and the UI `data-testid`s the e2e tests will use. Codex must not edit the contract; it raises issues through `ask_claude` instead.
2. **Run in parallel.**
   - Dispatch the frontend with `run --name frontend --ask --watch` and arm the Monitor.
   - Meanwhile write the backend and its contract tests, plus e2e tests written **from the contract only**.
   - Answer `[ASK]` events as they arrive.
3. **Review (Claude).** When `[DONE]` arrives, read the report and the diff. Check that Codex stayed inside its directory: `git diff --stat` plus `git diff --ignore-cr-at-eol` to tell real changes from line-ending noise.
4. **Integrate.** Start the backend, then run e2e (playwright-cli-skill, text-first output). Triage each failure by owner. Fix backend and test issues yourself. Send frontend issues with `continue --thread frontend --network "<exact failing check, URL, error text, expected>"`, then re-run.
5. **Finish.** When everything is green, **only Claude commits.** Stop the background server and the Monitor.

## Writing the task prompt

Codex starts with **none of your context**. Write the prompt the way you would brief a peer:
- Give the goal, the relevant files and paths, the constraints, what is already ruled out, and what "done" means (tests to run, output format).
- Ask for a concise final report: files changed, what was verified, and any open issues.
- Put long prompts in a file and pass `--prompt-file /tmp/task.md`, or pipe them on stdin, to avoid quoting problems.
- For machine-readable results, add `--output-schema schema.json`.

## Safety defaults (keep them unless the user says otherwise)

- `--sandbox workspace-write` (the default) lets Codex write inside cwd only. Use `read-only` for analysis or questions, which is what `review` uses automatically. Use `danger-full-access` **only** when the user explicitly asks.
- `--approval never` (the default): Codex never blocks waiting for a human. Commands that fail in the sandbox are reported back to Codex.
- Any approval request that still arrives is **declined** (`--approve deny`). Use `--approve allow` only with user consent.
- **Live + human approvals:** use `--watch --approval on-request --approve defer`. The script then never answers approvals, and the user approves inside the TUI. Approvals go to every subscriber and the first answer wins, so never use `allow` or `deny` when the user wants to approve.
- Do not run two writing jobs in the same working tree at the same time. Use separate worktrees or directories.

## Output contract

- **stderr** carries progress, one line per completed item: `$ cmd (exit N)`, `✎ file edits`, `» agent message`, and `[approval]` decisions.
- **stdout** carries the final result:
  ```
  ===== CODEX RESULT =====
  <Codex's final message>
  ===== META =====
  {"threadId":..., "turnId":..., "status":"completed|interrupted|failed|timeout", "durationMs":..., "filesChanged":[...], "commandsRun":N, "gitStatus":[...], "error":null}
  ```
- The exit code is 0 when the turn completed and 2 otherwise.
- `--timeout SEC` interrupts the turn when it expires. `--quiet` hides the progress lines. `--verbose` streams the agent's text deltas.
- The full JSON-RPC log for each session goes to `~/.codex-dispatch/logs/*.jsonl`, for debugging.

**After Codex finishes, verify its work.** Read the diff (`git -C <repo> diff`) and run the tests yourself before telling the user it is done. Report Codex's result as Codex's, not as your own.

## Examples

```bash
# Quick delegated fix
$CD run --cwd C:/repo --name fix-login "Fix the failing test in tests/auth.test.ts. Run 'bun test tests/auth.test.ts' to verify. Report the root cause and files changed."

# Long job in background + live TUI for the user
#   (Bash tool with run_in_background: true)
$CD run --cwd C:/repo --watch --timeout 1800 --prompt-file C:/tmp/task.md

# Detached + poll
$CD run --detach --cwd C:/repo "..."     # prints {"threadId":...}
$CD status --thread last                 # JSON: threadStatus, lastTurn.status, preview
$CD wait --thread last --timeout 900     # blocks until the turn ends, prints result
$CD continue --thread last "Also add a regression test."

# Codex review of the current branch against main, user watching live
$CD review --cwd C:/repo --base main --watch
```

## Troubleshooting

- Run `$CD doctor` to check the codex version, the daemon state, and the negotiated transport.
- `daemon unavailable … falling back`: the daemon could not start or attach, for example from an elevated or admin terminal. `--watch` will not work. Run the job without watching, or ask the user to start Claude Code from a non-elevated terminal. They can also start the daemon themselves with `! codex app-server daemon start`.
- `thread/resume` fails with "no rollout found": the thread has not finished its first turn yet. Use `status` instead.
- TUI watcher did not open: the script prints the exact command. Tell the user to run it in their own terminal, for example `codex resume <threadId> --remote unix://`. Do not run it through `!`, because it is interactive.
- Protocol reference for this machine's exact version: `codex app-server generate-json-schema --out DIR`. See `references/protocol.md` for the subset used here.
