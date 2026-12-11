# Codex app-server protocol: the subset used by codex-dispatch

This covers codex-cli 0.172. You can regenerate the full schema with `codex app-server generate-json-schema --out DIR [--experimental]`. The official reference is at https://developers.openai.com/codex/app-server.

## Transports
- **stdio** (`codex app-server`): JSON-RPC 2.0, one message per line (JSONL). The `"jsonrpc"` field may be omitted.
- **ws://IP:PORT** (`--listen ws://127.0.0.1:4500`): one message per text frame. Protect it with `--ws-auth capability-token --ws-token-file ABS` (the client then sends `Authorization: Bearer …`). The TUI connects with `--remote ws://… --remote-auth-token-env VAR`.
- **unix://[PATH]**: WebSocket (HTTP Upgrade) over AF_UNIX. This is **not** raw JSONL.
- **Shared daemon**:
  - Manage it with `codex app-server daemon start|stop|restart|version`.
  - Its control socket is `$CODEX_HOME/app-server-control/app-server-control.sock`, and it speaks WebSocket.
  - `codex app-server proxy` bridges stdio to that socket byte-for-byte, so the client must do the WS handshake itself and mask its frames. codex-dispatch implements this in about 80 lines (`WsOverStream`).
  - The plain `codex` TUI auto-attaches to the daemon (feature `daemon_auto_start`). `--profile`, most `-c` overrides, `--oss`, and `--no-daemon` bypass it.

## Lifecycle
```
→ initialize {clientInfo:{name,title,version}, capabilities:{experimentalApi, optOutNotificationMethods:[...]}}
→ initialized  (notification)
→ thread/start {cwd, sandbox: read-only|workspace-write|danger-full-access, approvalPolicy: never|on-request|untrusted, model?, developerInstructions?, ephemeral?}
   ← {thread:{id,...}}            (the caller is auto-subscribed to the thread)
→ turn/start {threadId, input:[{type:"text",text,text_elements:[]}|{type:"localImage",path}], model?, effort?, outputSchema?, sandboxPolicy?}
   ← {turn:{id,status:"inProgress"}}
   ← notifications: turn/started, item/started, item/*/delta, item/completed, turn/diff/updated, turn/plan/updated, thread/status/changed, error{willRetry}
   ← turn/completed {threadId, turn:{id,status: completed|interrupted|failed, error, durationMs, items}}
```
Other calls:
- `turn/steer {threadId, expectedTurnId, input}`: inject input into the running turn.
- `turn/interrupt {threadId, turnId}`: the turn then ends with status `interrupted`.
- `thread/resume {threadId, excludeTurns:true}`: subscribe a **second client** to a live thread. It receives the same stream. This is how the TUI watches live.
- `thread/read {threadId, includeTurns}`, `thread/loaded/list`, `thread/list`, `thread/name/set`, `thread/unsubscribe`.
- `review/start {threadId, target:{type:"uncommittedChanges"}|{type:"baseBranch",branch}|{type:"commit",sha}|{type:"custom",instructions}}`.

## ThreadItem types (`item/completed.params.item.type`)
- `agentMessage{text}`
- `commandExecution{command,exitCode,status,aggregatedOutput}`
- `fileChange{changes:[{path,kind,diff}]}`
- `mcpToolCall`, `webSearch`, `plan`, `reasoning`
- `collabAgentToolCall`, `enteredReviewMode`/`exitedReviewMode`, `contextCompaction`

## Server → client requests
Answer with a JSON-RPC response that carries the same id.

| method | response |
|---|---|
| `item/commandExecution/requestApproval` | `{decision: accept\|acceptForSession\|decline\|cancel}` |
| `item/fileChange/requestApproval` | `{decision: accept\|acceptForSession\|decline\|cancel}` |
| `item/permissions/requestApproval` | `{permissions:{...}, scope:"turn"\|"session"}` |
| `item/tool/requestUserInput` | `{answers:{}}` |
| `mcpServer/elicitation/request` | `{action:"accept"\|"decline"\|"cancel", content}` |
| legacy `execCommandApproval` / `applyPatchApproval` | `{decision: approved\|denied\|abort}` |

Approval requests go to **every** subscriber of the thread, and the first answer wins. A passive observer must not answer. This is what codex-dispatch's `--approve defer` is for.

## Behaviour verified on this machine (0.172, Windows)
- A detached turn keeps running in the daemon after the client disconnects, and a new client can `thread/resume` it and get the live stream.
- A thread unloads about 60 s after its last subscriber leaves (`thread_unload_delay_secs`).
- `codex resume <id> --remote unix://` attaches the TUI to the daemon thread.

## Comparison with other approaches
- **`codex exec --json`**: a one-shot subprocess. Nothing else can attach to it, and it cannot be steered.
- **`codex mcp-server`**: removed in 0.154. Tools built on `codex`/`codex-reply` no longer work.
- **openai/codex-plugin-cc**: a per-workspace broker that owns a private stdio app-server and serves one client at a time. It has good job UX (background, status, result, cancel, review gate), but the TUI cannot attach because the broker bypasses the daemon.
- **codex-dispatch (this)**: uses the shared daemon, so it gets persistent threads, detach and poll, steering, and live TUI attach, with stdio as the fallback.
