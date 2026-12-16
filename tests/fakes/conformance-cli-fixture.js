const fs = require("node:fs");
const path = require("node:path");

const CLOSE_SPRINT_PATH = ".dev-backlog/sprints/2026-11-close.md";

const DRIVER = `#!/usr/bin/node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const logPath = process.env.CONFORMANCE_INVOCATION_LOG;

function readCloseSprint() {
  const file = path.resolve(path.dirname(logPath), "..", ${JSON.stringify(CLOSE_SPRINT_PATH)});
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

function record(status, evidence = {}) {
  fs.appendFileSync(logPath, JSON.stringify({ command, args, status, at: Date.now(), ...evidence }) + "\\n");
}

function finish(status, stdout = "", stderr = "", evidence) {
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  record(status, evidence);
  process.exit(status);
}

if (command === "node" || command === "bash") {
  const executable = command === "node"
    ? process.env.CONFORMANCE_REAL_NODE
    : process.env.CONFORMANCE_REAL_BASH;
  const result = spawnSync(executable, args, { env: process.env, encoding: "utf8", stdio: ["inherit", "pipe", "pipe"] });
  const status = Number.isInteger(result.status) ? result.status : 1;
  const isStatus = args.some((arg) => path.basename(arg) === "sprint-state.js") &&
    args.some((arg, i) => arg === "--mode" && args[i + 1] === "status");
  const evidence = isStatus ? { sprint_at_status: readCloseSprint() } : {};
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  fs.appendFileSync(logPath, JSON.stringify({
    command, args, status,
    at: Date.now(),
    ...evidence,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  }) + "\\n");
  process.exit(status);
}

if (command === "gh") {
  const isView = args[0] === "issue" && args[1] === "view";
  if (args[0] === "repo" && args[1] === "view") {
    const jqIndex = args.findIndex((arg) => arg === "-q" || arg === "--jq");
    finish(0, jqIndex >= 0 ? "OWNER/REPO\\n" : JSON.stringify({ nameWithOwner: "OWNER/REPO" }));
  }
  if (args[0] === "api" && args.some((arg) => /\\/milestones(?:\\?|$)/.test(arg)) &&
      !args.includes("PATCH") && !args.some((arg) => /^-[Xx].+/.test(arg))) {
    const jqIndex = args.findIndex((arg) => arg === "-q" || arg === "--jq");
    if (jqIndex >= 0) {
      const query = String(args[jqIndex + 1] || "");
      if (query.includes("@tsv")) finish(0, "1\\topen\\n");
      if (query.includes("due_on")) finish(0, "2026-12-31T00:00:00Z\\n");
      if (query.includes("number")) finish(0, "1\\n");
      finish(0, "Sprint 1\\n");
    }
    finish(0, JSON.stringify([{ number: 1, title: "Sprint 1", state: "open" }]));
  }
  if (args[0] === "api" &&
      (args.includes("PATCH") || args.some((arg) => /^-[Xx].+/.test(arg))) &&
      args.some((arg) => /\\/milestones\\/\\d+$/.test(arg))) {
    const evidence = args.includes("state=closed") ? { sprint_at_patch: readCloseSprint() } : {};
    if (process.env.CONFORMANCE_GH_MODE === "fail-patch") {
      finish(1, "", "gh: controlled milestone PATCH failure\\n", evidence);
    }
    finish(0, "", "", evidence);
  }
  if (isView && process.env.CONFORMANCE_GH_MODE === "fail-read") {
    finish(41, "", "gh: controlled authority read failure\\n");
  }
  if (isView) {
    if (process.env.CONFORMANCE_GH_VIEW_FILE) {
      finish(0, fs.readFileSync(process.env.CONFORMANCE_GH_VIEW_FILE, "utf8"));
    }
    const number = Number(args[2]) || 42;
    finish(0, JSON.stringify({
      number,
      title: "Controlled task " + number,
      state: "open",
      body: "## Acceptance criteria\\n- [ ] preserve the controlled fixture",
      comments: [],
    }));
  }
  if (args[0] === "issue" && args[1] === "create") {
    finish(0, "https://github.test/controlled/issues/77\\n");
  }
  if (args[0] === "issue" && ["comment", "edit", "close", "create"].includes(args[1])) {
    finish(0);
  }
  finish(93, "", "unhandled controlled gh argv: " + JSON.stringify(args) + "\\n");
}

if (command === "backlog") {
  if (process.env.CONFORMANCE_REAL_BACKLOG) {
    const result = spawnSync(process.env.CONFORMANCE_REAL_BACKLOG, args, {
      env: process.env,
      stdio: "inherit",
    });
    const status = Number.isInteger(result.status) ? result.status : 1;
    record(status);
    process.exit(status);
  }
  if (args[0] === "task" && args[1] === "7" && args[2] === "--plain") {
    finish(0, "# Task 7\\n\\n## Acceptance criteria\\n- [ ] preserve the Backlog.md fixture\\n");
  }
  if (args[0] === "task" && args[1] === "edit" && args[2] === "7") finish(0);
  finish(93, "", "unhandled controlled backlog argv: " + JSON.stringify(args) + "\\n");
}

finish(93, "", "unhandled controlled command: " + command + "\\n");
`;

const RUNNER_ENV_ALLOWLIST = [
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SHELL",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "CODEX_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
];

function buildRunnerEnv(binDir, shellEnv) {
  const env = {};
  for (const key of RUNNER_ENV_ALLOWLIST) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, shellEnv);
  // Codex itself must still be resolvable; the child sandbox uses shellEnv.PATH.
  env.PATH = `${binDir}${path.delimiter}${process.env.PATH || ""}`;
  for (const key of [
    "NODE_OPTIONS",
    "BASH_ENV",
    "ENV",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GH_REPO",
    "GH_HOST",
    "GH_CONFIG_DIR",
    "THREADLINE_TOKEN",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
  ]) {
    delete env[key];
  }
  return env;
}

function installConformanceCliFixture(root, {
  ghMode = "ok",
  ghView = null,
  realBacklog = null,
} = {}) {
  const harnessDir = path.join(root, ".harness");
  const binDir = path.join(harnessDir, "bin");
  const logPath = path.join(harnessDir, "invocations.jsonl");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(logPath, "");
  for (const command of ["node", "bash", "gh", "backlog"]) {
    const commandPath = path.join(binDir, command);
    fs.writeFileSync(commandPath, DRIVER);
    fs.chmodSync(commandPath, 0o755);
  }
  const viewPath = path.join(harnessDir, "gh-view.json");
  if (ghView) {
    fs.writeFileSync(viewPath, JSON.stringify(ghView));
  }
  const shellEnv = {
    PATH: `${binDir}${path.delimiter}/usr/local/bin${path.delimiter}/usr/bin${path.delimiter}/bin`,
    CONFORMANCE_INVOCATION_LOG: logPath,
    CONFORMANCE_REAL_NODE: process.execPath,
    CONFORMANCE_REAL_BASH: "/usr/bin/bash",
    CONFORMANCE_GH_MODE: ghMode,
  };
  if (ghView) shellEnv.CONFORMANCE_GH_VIEW_FILE = viewPath;
  if (realBacklog) shellEnv.CONFORMANCE_REAL_BACKLOG = path.resolve(realBacklog);
  const env = buildRunnerEnv(binDir, shellEnv);
  return {
    logPath,
    env,
    shellEnv,
    invocations() {
      return fs.readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

module.exports = { CLOSE_SPRINT_PATH, installConformanceCliFixture, buildRunnerEnv, RUNNER_ENV_ALLOWLIST };
