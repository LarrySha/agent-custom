// playwright-cli run-code test template. Copy, rename, fill in the steps.
// Run:  playwright-cli open <BASE_URL>            (once; reuse the session across runs)
//       playwright-cli --raw run-code --filename=path/to/test.js | jq -r .
// Exit code 1 + the PASS/FAIL list on failure; the summary string on success.
// run-code runs one function expression with `page`; no require/process/imports. fetch, URL, timers are available.
async page => {
  const BASE = page.url().startsWith('http') ? new URL(page.url()).origin : 'http://localhost:3000';
  const results = [];
  const problems = [];
  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
  const eq = (a, b, msg = 'value') => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  const step = async (name, fn) => {
    try { await fn(); results.push(`PASS  ${name}`); }
    catch (e) { results.push(`FAIL  ${name}  ${String(e.message).split('\n')[0].slice(0, 200)}`); }
  };

  // Collect console errors and HTTP >= 400 as one-line text (add filters for expected errors).
  const onConsole = (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()} @ ${m.location().url}`); };
  const onResponse = (r) => { if (r.status() >= 400) problems.push(`http ${r.status()} ${r.request().method()} ${r.url()}`); };
  page.on('console', onConsole);
  page.on('response', onResponse);

  await page.goto(BASE + '/');

  await step('page shows main heading', async () => {
    await page.getByRole('heading', { level: 1 }).waitFor();
  });
  // await step('...', async () => { ... });

  await step('no console/http errors', async () => eq(problems, [], 'problems'));

  page.off('console', onConsole);
  page.off('response', onResponse);
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  const summary = `${results.join('\n')}\n${results.length - failed}/${results.length} passed`;
  if (failed) throw new Error('\n' + summary);
  return summary;
}
