---
name: jetbrains-debugger
description: Usage guide for mcp__intellij-debugger__* tools (run configs, breakpoints, stepping, variables, evaluate). Load when runtime behavior must be inspected in a JetBrains IDE instead of guessing from code.
---

# JetBrains Debugger MCP

Debug in the IDE to observe real runtime state instead of guessing from code. Full parameters, defaults and return schemas: [references/tool-reference.md](references/tool-reference.md) — `rg -n -A 30 '^### .<tool_name>' references/tool-reference.md` for the one you need instead of reading it whole.

**Use it when** a bug depends on runtime state (wrong values, unexpected nulls, surprising flow), reading code doesn't explain it, a test fails for a non-obvious reason, you need to confirm a hypothesis about execution, or the user asks to debug.
**Skip it when** the fix is obvious from the code (syntax error, typo, missing import, off-by-one), or there is no debuggable run configuration / Android process.

## Standard sequence

```
1. list_run_configurations          -- pick one with can_debug: true
2. set_breakpoint                   -- BEFORE starting (works without a session)
3. start_debug_session
4. wait_for_pause(timeout=60)       -- blocks until paused, returns full status
5. evaluate_expression              -- test hypotheses
6. step_over / step_into / step_out / resume_execution
7. wait_for_pause(timeout=10..60)   -- after EVERY step/resume
8. stop_debug_session               -- always clean up
```

## Rules

1. **Step/resume return immediately** (`newState: "running"`). Always follow with `wait_for_pause`, which returns variables, stack, source and location when the pause happens. No polling.
2. **`get_debug_session_status`** re-inspects without waiting and returns variables + stack + source + location in one call. Call `get_variables` / `get_stack_trace` / `get_source_context` separately only for non-default parameters (other frame, more context lines).
3. **Lines are 1-based**, as shown in the editor.
4. **File paths are absolute** for `set_breakpoint`, `run_to_line`, `jump_to_line`, `get_source_context`. Files inside JARs: `/path/lib-sources.jar!/com/example/Foo.kt`.
5. `session_id` is optional with a single session; `project_path` is required when several projects are open.
6. **Requires a paused session:** `resume_execution`, `step_*`, `run_to_line`, `jump_to_line`, `get_stack_trace`, `select_stack_frame`, `list_threads`, `get_variables`, `set_variable`, `evaluate_expression`.
7. **`evaluate_expression` may be safety-filtered** by IDE settings (breakpoint `condition` / `log_message` too). If blocked, use `get_variables` or a simpler field/arithmetic expression without method calls. In non-Unrestricted modes, string templates (Kotlin `${...}`, JS backticks, Python f-strings) are rejected; use plain references or concatenation. Don't retry blocked process / filesystem / network / reflection / native-loading / env operations unless the user changes the setting.

## Other entry points

- **Run without debugging:** `execute_run_configuration` with `mode: "run"`; keep its `run:` sessionId. Check `list_run_sessions` and `get_run_console_output` (`starting` is not success; page backward with `lines`/`offset`/`max_chars`). Stop it with `stop_run_session` — debug tools reject run IDs. Console history is IDE-owned and lost after clear/eviction/tab reuse.
- **Running Android app:** `list_android_processes`, then `attach_android_debugger` with the exact process name or PID and device serial (needs the Android plugin and a connected device/emulator). For LLDB startup commands/symbol dirs, or if auto-attach is unavailable, have the user use the IDE's **Attach Debugger to Android Process** action, then find it with `list_debug_sessions`.

## Patterns

- **Why is a value wrong:** breakpoint where it's used → inspect inputs in the `wait_for_pause` result → if already wrong, move the breakpoint earlier in the call chain → `resume_execution` + `wait_for_pause`.
- **Specific loop iteration:** `set_breakpoint` with `condition: "i == 50"`; runs at full speed until true.
- **Trace without stopping:** `set_breakpoint` with `log_message: "id={id}"` and `suspend_policy: "none"`, then read `get_console_output` (retry later if `hasDeferredOutput: true`).
- **Another stack frame:** `select_stack_frame` (0 = current, 1 = caller…), then `get_variables` / `evaluate_expression` run in that frame.
- **Test a fix without restarting:** `evaluate_expression` the corrected logic → `set_variable` to inject the value → `resume_execution`.
- **Re-run or skip code (Python/pydevd only):** `set_variable` to fix an input → `jump_to_line` back (nothing executes; stays paused) → `step_over` + `wait_for_pause`. Or jump past a crashing call. `jump_to_line` stays within the current function and **skips** code; use `run_to_line` to execute up to a line. `isError: true` with `status: "completion_unverified"` means unknown, not failed: inspect the session before anything else and don't auto-retry (a matching line on another thread is not confirmation).

## Native languages (Rust, C, C++, Go, Swift — LLDB/GDB)

Java, Kotlin, Python, JS/TS, PHP and Ruby support everything. With native debuggers:
- `evaluate_expression` method calls (`s.len()`, `vec.size()`) may fail; inspect with `get_variables` instead.
- `set_variable` works for primitives only; complex types may fail.
- `log_message` with `{expr}` placeholders is rejected; use a plain message or a single bare `{expr}`.
