## Repeatable tests (run-code)

Write the test as one function file and run it in the open session. No npm install and no browser relaunch are needed. Start from `~/.claude/skills/playwright-cli-skill/templates/test.js`: it has step/assert helpers, collects console and HTTP errors as text, and throws on failure, which sets exit code 1.

```bash
playwright-cli open http://127.0.0.1:8787/
playwright-cli --raw run-code --filename=e2e/app.test.js | jq -r .   # prints PASS/FAIL lines, "N/M passed"
```

run-code limits:
- The file holds a single `async page => { … }` expression.
- No `require`, `import` or `process`. `fetch`, `URL` and timers are available.
- Use `page.context()` for cookies, permissions and so on.

**Projects that already use `@playwright/test`:**
- Run `PLAYWRIGHT_HTML_OPEN=never npx playwright test --reporter=line --workers=2` (default = half the CPU cores, each a browser; raise only if the user asks). Run a single file/test (`path:line` or `-g`) while iterating, the full suite only at the end.
- To debug a failing test, run it with `--debug=cli` in the background, wait for the printed session name, then `playwright-cli attach <name>`.

**Turning interactions into test code:**
- Start the session with codegen on: `PLAYWRIGHT_MCP_CODEGEN=typescript playwright-cli -s=gen open <url>`. Each action then prints the matching Playwright code.
- Alternatively use `recording-start` / `recording-stop`.
- `generate-locator e5 --raw` gives a stable locator for a ref.
