// PostToolUse hook: run shellcheck on shell scripts that were just written or edited.
// Exits 0 silently (no tokens used) for clean files, non-shell files, or when shellcheck is not installed.
// On findings, writes them to stderr and exits 2 so Claude sees and fixes them.
const { spawnSync } = require("child_process");

let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  let filePath;
  try {
    filePath = JSON.parse(input)?.tool_input?.file_path;
  } catch {
    process.exit(0);
  }
  if (!filePath || !/\.(sh|bash)$/i.test(filePath)) process.exit(0);

  const r = spawnSync("shellcheck", ["-f", "gcc", filePath], { encoding: "utf8" });
  if (r.error) process.exit(0); // shellcheck not installed
  if (r.status === 0) process.exit(0);

  const out = (r.stdout || r.stderr || "").trim();
  if (!out) process.exit(0);
  process.stderr.write(`shellcheck found issues, please fix:\n${out}\n`);
  process.exit(2);
});
