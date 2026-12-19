const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { withFileLock } = require("../skills/dev-backlog/scripts/lib.js");
const { execute, resolveLogPath } = require("../skills/backlog-triage/scripts/triage-apply.js");

const sprint = require.resolve("../skills/dev-backlog/scripts/sprint-init.js");
const triage = require.resolve("../skills/backlog-triage/scripts/triage-apply.js");

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runCli(cwd, id, script, ...args) {
  const file = path.join(cwd, id + ".stderr");
  const fd = fs.openSync(file, "w");
  try {
    const child = spawn(process.execPath, ["--require", "./preload.cjs", script, ...args], {
      cwd, stdio: ["ignore", "ignore", fd], timeout: 15000,
    });
    const [code, signal] = await once(child, "close");
    assert.equal(signal, null);
    return { code, stderr: fs.readFileSync(file, "utf8") };
  } finally {
    fs.closeSync(fd);
  }
}

test("concurrent sprint-init rejects the overlapping track and releases the lock", async (t) => {
  const cwd = workspace(t);
  // Widen the window between the overlap scan and exclusive creation.
  fs.writeFileSync(path.join(cwd, "preload.cjs"), `
    const fs = require("node:fs");
    const write = fs.writeFileSync;
    fs.writeFileSync = function (file, ...args) {
      if (String(file).endsWith(".md")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      return write(file, ...args);
    };
  `);
  const results = await Promise.all([
    runCli(cwd, "a", sprint, "parent", "--scope", "src/**"),
    runCli(cwd, "b", sprint, "child", "--scope", "src/auth/**"),
  ]);
  results.sort((a, b) => a.code - b.code);
  assert.deepEqual(results.map(r => r.code), [0, 1], JSON.stringify(results));
  assert.match(results[1].stderr, /Active track overlaps on scope/);
  const files = fs.readdirSync(path.join(cwd, ".dev-backlog", "sprints"));
  assert.equal(files.length, 1);
  assert.match(files[0], /-(parent|child)\.md$/);
});

test("concurrent triage applies mutate once and leave a complete unlocked log", async (t) => {
  const cwd = workspace(t);
  fs.writeFileSync(path.join(cwd, "report.md"), [
    "---", "generated: 2026-04-18", "---", "## Apply Checklist",
    '<!-- triage:revisit #104 reason="needs owner" -->', "- [x] Accept", "",
  ].join("\n"));
  // Invoke the fake through Node on both platforms. Windows execFile cannot run .cmd directly.
  fs.writeFileSync(path.join(cwd, "preload.cjs"), `
    const cp = require("node:child_process");
    const exec = cp.execFileSync;
    cp.execFileSync = (command, args, options) => {
      if (command !== "gh") throw new Error(command);
      return exec(process.execPath, ["gh.cjs", ...args], options);
    };
  `);
  fs.writeFileSync(path.join(cwd, "gh.cjs"), `
    require("node:fs").appendFileSync("calls", JSON.stringify(process.argv.slice(2)) + "\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  `);
  const results = await Promise.all(["a", "b"].map(id =>
    runCli(cwd, id, triage, "report.md", "--apply", "--yes")));
  assert.deepEqual(results.map(r => r.code), [0, 0], JSON.stringify(results));
  const calls = fs.readFileSync(path.join(cwd, "calls"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map(args => args.slice(0, 3)), [["issue", "comment", "104"]]);
  const log = resolveLogPath("2026-04-18", cwd);
  const lines = fs.readFileSync(log, "utf8").split("\n");
  assert.equal(lines.pop(), "");
  assert.deepEqual(lines.map(line => JSON.parse(line).result), ["applied", "already-applied"]);
  assert.deepEqual(fs.readdirSync(path.dirname(log)), [path.basename(log)]);
});

test("expired locks recover, live owners time out, and cleanup respects replacement tokens", (t) => {
  const file = path.join(workspace(t), "test.lock");
  const old = { pid: process.pid, token: "old", createdAt: Date.now() - 60000 };
  fs.writeFileSync(file, JSON.stringify(old));
  withFileLock(file, () => {
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(owner.pid, process.pid);
    assert.notEqual(owner.token, old.token);
    assert.throws(() => withFileLock(file, assert.fail, { timeoutMs: 50 }), /Timed out/);
    fs.writeFileSync(file, JSON.stringify({ ...owner, token: "replacement" }));
  }, { staleMs: 1000 });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, "replacement");
});

test("a dead PID permits immediate recovery and a thrown action releases the lock", (t) => {
  const cwd = workspace(t);
  const file = path.join(cwd, "test.lock");
  const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(child.status, 0);
  fs.writeFileSync(file, JSON.stringify({ pid: child.pid, token: "old", createdAt: Date.now() }));
  assert.throws(() => withFileLock(file, () => {
    throw new Error("action failed");
  }, { timeoutMs: 2000 }), /action failed/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test("dry-run ignores a held lock and malformed apply logs release it", (t) => {
  const cwd = workspace(t);
  const log = resolveLogPath("2026-04-18", cwd);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, "broken\n");
  fs.writeFileSync(path.join(cwd, "report.md"), "---\ngenerated: 2026-04-18\n---\n## Apply Checklist\n");
  withFileLock(`${log}.lock`, () => {
    assert.equal(execute(["report.md"], { cwd }).exitCode, 0);
  });
  const result = execute(["report.md", "--apply", "--yes"], { cwd });
  assert.match(result.error, /Malformed apply log/);
  assert.deepEqual(fs.readdirSync(path.dirname(log)), [path.basename(log)]);
});
