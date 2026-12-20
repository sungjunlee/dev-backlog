const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const SKILL_SCRIPTS = path.resolve(__dirname, "../../skills/dev-backlog/scripts");
const { checkSprintShape } = require(path.join(SKILL_SCRIPTS, "backlog-doctor.js"));
const { runDoctor } = require(path.join(SKILL_SCRIPTS, "backlog-doctor.js"));
const { readSprintState, parseFrontmatter } = require(path.join(SKILL_SCRIPTS, "sprint-state.js"));
const {
  parseArgs,
  buildComponentFrontmatterLine,
  buildSprintContent,
  listActiveSprintFiles,
  createSprintFile,
} = require(path.join(SKILL_SCRIPTS, "sprint-init.js"));

function snapshot(directory) {
  const result = {};
  function walk(current, relative = "") {
    if (!fs.existsSync(current)) return;
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const key = path.join(relative, name);
      const stat = fs.lstatSync(full);
      result[key] = {
        type: stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "symlink" : "file",
        bytes: stat.isFile() ? fs.readFileSync(full, "base64") : null,
      };
      if (stat.isDirectory()) walk(full, key);
    }
  }
  walk(directory);
  return result;
}

describe("parseArgs", () => {
  it("parses topic and milestone", () => {
    const parsed = parseArgs(["auth-system", "--milestone", "Sprint W13"]);
    assert.deepEqual(parsed, {
      topic: "auth-system",
      milestone: "Sprint W13",
    });
  });

  it("defaults milestone to topic", () => {
    const parsed = parseArgs(["auth-system"]);
    assert.equal(parsed.topic, "auth-system");
    assert.equal(parsed.milestone, "auth-system");
  });

  it("returns usage error when topic is missing", () => {
    const parsed = parseArgs([]);
    assert.match(parsed.error, /Usage: sprint-init\.js/);
  });

  it("returns usage error when only --milestone is provided without a topic", () => {
    const parsed = parseArgs(["--milestone", "Sprint W13"]);
    assert.match(parsed.error, /Usage: sprint-init\.js/);
  });

  it("parses --scope into a glob list, splitting on commas (#292)", () => {
    const parsed = parseArgs(["auth", "--scope", "src/auth/**, src/authz/**"]);
    assert.deepEqual(parsed.scope, ["src/auth/**", "src/authz/**"]);
  });

  it("omits the scope key entirely when --scope is not passed (#292)", () => {
    assert.ok(!("scope" in parseArgs(["auth"])));
  });

  it("rejects --scope without a value (#292)", () => {
    assert.match(parseArgs(["auth", "--scope"]).error, /Missing value for --scope/);
    assert.match(parseArgs(["auth", "--scope", "--milestone"]).error, /Missing value for --scope/);
  });

  it("parses --component as an explicit track axis (#331)", () => {
    const parsed = parseArgs(["auth", "--component", "sprint-execution"]);
    assert.equal(parsed.component, "sprint-execution");
    assert.ok(!("scope" in parsed));
  });

  it("rejects --component without a value or together with --scope (#331)", () => {
    assert.match(parseArgs(["auth", "--component"]).error, /Missing value for --component/);
    assert.match(
      parseArgs(["auth", "--component", "sprint-execution", "--scope", "src/**"]).error,
      /cannot be used together/,
    );
  });
});

describe("buildSprintContent", () => {
  it("renders sprint markdown with an empty Plan and no spec-axis frontmatter", () => {
    const content = buildSprintContent({
      milestone: "Sprint W13",
      started: "2026-04-05",
      due: "TBD",
      topic: "auth-system",
    });

    assert.match(content, /^---\n/);
    assert.match(content, /^milestone: "Sprint W13"$/m);
    assert.match(content, /started: 2026-04-05/);
    assert.match(content, /due: TBD\n---/);
    assert.match(content, /# auth-system/);
    assert.match(content, /^## Plan$/m);
    assert.doesNotMatch(content, /^- \[ \]/m);
  });

  it("round-trips consecutive apostrophes in the default milestone and component", () => {
    const topic = "Handle SQL '' literals";
    const component = "sql''parser";
    const content = buildSprintContent({
      ...parseArgs([topic, "--component", component]),
      started: "2026-04-05", due: "TBD",
    });
    const parsed = parseFrontmatter(content);
    assert.equal(parsed.milestone, topic);
    assert.equal(parsed.component, component);
    assert.match(content, /^# Handle SQL '' literals$/m);
  });

  it("round-trips a component with backslashes and apostrophes through the frontmatter", () => {
    for (const component of ["foo\\", "a\\b", "it's\\"]) {
      const content = buildSprintContent({
        ...parseArgs(["topic", "--component", component]),
        started: "2026-04-05", due: "TBD",
      });
      assert.equal(parseFrontmatter(content).component, component, content);
    }
  });

  it("omits both spec fields when none were requested (B3, #426)", () => {
    const content = buildSprintContent({
      milestone: "m", started: "2026-04-05", due: "TBD", topic: "cold",
    });
    assert.match(content, /due: TBD\n---/);
    assert.doesNotMatch(content, /^objectives:/m);
    assert.doesNotMatch(content, /^component:/m);
  });

  it("emits a scope: line only when explicitly requested (D2, #292)", () => {
    const scoped = buildSprintContent({
      milestone: "m", started: "2026-04-05", due: "TBD", topic: "t",
      scope: ["src/auth/**", "src/authz/**"],
    });
    assert.match(scoped, /^scope: \["src\/auth\/\*\*", "src\/authz\/\*\*"\]$/m);
    assert.match(scoped, /due: TBD\nscope: \["src\/auth\/\*\*", "src\/authz\/\*\*"\]\n---/);

    const unscoped = buildSprintContent({
      milestone: "m", started: "2026-04-05", due: "TBD", topic: "t",
    });
    assert.doesNotMatch(unscoped, /^scope:/m);
  });

  it("never emits objectives:, whatever spec/ holds (#426)", () => {
    const content = buildSprintContent({
      milestone: "m", started: "2026-04-05", due: "TBD", topic: "t",
      component: "anything-goes",
    });
    assert.doesNotMatch(content, /^objectives:/m);
    assert.match(content, /^component: "anything-goes"$/m);
  });

  it("emits the requested component verbatim; it is a free string (#331, #426)", () => {
    const content = buildSprintContent({
      milestone: "m", started: "2026-04-05", due: "TBD", topic: "t",
      component: "sprint-execution",
    });
    assert.match(content, /^component: "sprint-execution"$/m);
    assert.doesNotMatch(content, /^component: ""$/m);
  });
});

describe("buildComponentFrontmatterLine", () => {
  it("returns empty string when no component was requested", () => {
    assert.equal(buildComponentFrontmatterLine(undefined), "");
    assert.equal(buildComponentFrontmatterLine(""), "");
  });
  it("returns one trailing-newline-terminated line when a component was requested", () => {
    assert.equal(buildComponentFrontmatterLine("sprint-execution"), 'component: "sprint-execution"\n');
  });
});

describe("createSprintFile", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sprint-init-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates the sprint and execution directories in a fresh repository (#499)", () => {
    const cli = path.join(SKILL_SCRIPTS, "sprint-init.js");
    const run = spawnSync(process.execPath, [cli, "fresh-plan", "--scope", "src/fresh/**"], {
      cwd: tmpDir,
      encoding: "utf8",
    });

    assert.equal(run.status, 0, run.stdout + run.stderr);
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    const names = fs.readdirSync(sprintsDir);
    assert.equal(names.length, 1);
    assert.match(names[0], /^\d{4}-\d{2}-fresh-plan\.md$/);
    assert.match(fs.readFileSync(path.join(sprintsDir, names[0]), "utf8"), /^scope: \["src\/fresh\/\*\*"\]$/m);
  });

  it("refuses irregular execution-root and sprints paths before any write (#499)", () => {
    const cli = path.join(SKILL_SCRIPTS, "sprint-init.js");
    const cases = [
      {
        arrange() { fs.writeFileSync(path.join(tmpDir, ".dev-backlog"), "root bytes\n"); },
        message: /unsafe execution root path/,
      },
      {
        arrange() {
          fs.rmSync(path.join(tmpDir, ".dev-backlog"), { force: true });
          fs.mkdirSync(path.join(tmpDir, ".dev-backlog"));
          fs.writeFileSync(path.join(tmpDir, ".dev-backlog", "sprints"), "sprints bytes\n");
        },
        message: /unsafe sprints path/,
      },
    ];

    for (const testCase of cases) {
      testCase.arrange();
      const before = snapshot(tmpDir);
      const run = spawnSync(process.execPath, [cli, "unsafe"], { cwd: tmpDir, encoding: "utf8" });
      assert.equal(run.status, 1);
      assert.match(run.stdout + run.stderr, testCase.message);
      assert.deepEqual(snapshot(tmpDir), before);
    }
  });

  it("refuses symlinked execution-root and sprints paths before any write (#499)", (t) => {
    const cli = path.join(SKILL_SCRIPTS, "sprint-init.js");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sprint-init-outside-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    try {
      fs.symlinkSync(outside, path.join(tmpDir, ".dev-backlog"), "dir");
    } catch (error) {
      if (process.platform === "win32" && error.code === "EPERM") {
        t.skip("Windows symlink privilege unavailable");
        return;
      }
      throw error;
    }
    let before = snapshot(tmpDir);
    let run = spawnSync(process.execPath, [cli, "unsafe-root"], { cwd: tmpDir, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stdout + run.stderr, /unsafe execution root path/);
    assert.deepEqual(snapshot(tmpDir), before);

    fs.unlinkSync(path.join(tmpDir, ".dev-backlog"));
    fs.mkdirSync(path.join(tmpDir, ".dev-backlog"));
    fs.symlinkSync(outside, path.join(tmpDir, ".dev-backlog", "sprints"), "dir");
    before = snapshot(tmpDir);
    run = spawnSync(process.execPath, [cli, "unsafe-sprints"], { cwd: tmpDir, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stdout + run.stderr, /unsafe sprints path/);
    assert.deepEqual(snapshot(tmpDir), before);
  });

  it("adds a sprint without changing existing sprint, context, or leftover backlog bytes (#499)", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    fs.mkdirSync(sprintsDir, { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "backlog", "sprints"), { recursive: true });
    const existing = path.join(sprintsDir, "2026-01-existing.md");
    const context = path.join(sprintsDir, "_context.md");
    const leftover = path.join(tmpDir, "backlog", "sprints", "leftover.md");
    fs.writeFileSync(existing, Buffer.from([0x2d, 0x2d, 0x2d, 0x0d, 0x0a, 0xff]));
    fs.writeFileSync(context, "context\r\n");
    fs.writeFileSync(leftover, "leftover\r\n");
    const before = [existing, context, leftover].map((file) => fs.readFileSync(file));

    createSprintFile({
      topic: "new",
      milestone: "M",
      sprintsDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.deepEqual([existing, context, leftover].map((file) => fs.readFileSync(file)), before);
  });

  it("uses only trimmed frontmatter status across every Node reader (#496, #498)", () => {
    const backlogDir = path.join(tmpDir, ".dev-backlog");
    const sprintsDir = path.join(backlogDir, "sprints");
    fs.mkdirSync(sprintsDir, { recursive: true });
    const bodyOnly = path.join(sprintsDir, "body-only.md");
    const active = path.join(sprintsDir, "active.md");
    fs.writeFileSync(bodyOnly, "---\nstatus: completed\n---\n\nstatus: active\n");
    fs.writeFileSync(active, "---\nstatus: active \ncomponent: auth\n---\n");

    assert.deepEqual(listActiveSprintFiles(sprintsDir), ["active.md"]);
    assert.equal(readSprintState({ backlogDir }).active_sprints[0].path, active);
    const doctor = runDoctor({ repoRoot: tmpDir });
    // Doctor display paths are repo-relative and portable (forward slashes).
    assert.deepEqual(doctor.checks[0].detail.active_files, [".dev-backlog/sprints/active.md"]);
    assert.throws(() => createSprintFile({
      topic: "new", milestone: "M", component: "auth", sprintsDir,
      today: new Date("2026-04-05T09:00:00Z"),
    }), /active\.md/);
  });

  it("refuses unsupported scope syntax and enforces a supported parent prefix (#496)", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    fs.mkdirSync(sprintsDir, { recursive: true });
    const cli = path.join(SKILL_SCRIPTS, "sprint-init.js");
    const invoke = (topic, scope) => spawnSync(process.execPath,
      [cli, topic, "--scope", scope], { cwd: tmpDir, encoding: "utf8" });
    const invalid = invoke("invalid", "src/**/*.ts");
    assert.equal(invalid.status, 1);
    assert.deepEqual(fs.readdirSync(sprintsDir), []);
    fs.writeFileSync(path.join(sprintsDir, "parent.md"),
      '---\nstatus: active\nscope: ["src/**"]\n---\n');
    const blocked = invoke("nested", "src/auth/**");
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout + blocked.stderr, /parent\.md/);
    fs.rmSync(path.join(sprintsDir, "parent.md"));
    assert.equal(invoke("nested", "src/auth/**").status, 0);
  });

  it("derives the filename month from the UTC date across local timezone boundaries (TZ-08)", (t) => {
    // 2026-12-31T18:00:00Z is 2027-01-01 03:00 in KST (UTC+9).
    const today = new Date("2026-12-31T18:00:00Z");
    const script = [
      "const path = require('path');",
      `const { createSprintFile } = require(${JSON.stringify(path.join(SKILL_SCRIPTS, "sprint-init.js"))});`,
      "const result = createSprintFile({",
      "  topic: 'boundary', milestone: 'M',",
      `  sprintsDir: process.argv[1], today: new Date(${JSON.stringify(today.toISOString())}),`,
      "});",
      "process.stdout.write(JSON.stringify({",
      "  sprintFile: path.basename(result.sprintFile),",
      "  started: result.started,",
      "  content: result.content,",
      "}));",
    ].join("\n");

    for (const tz of ["UTC", "Asia/Seoul", "America/Los_Angeles"]) {
      const dir = path.join(tmpDir, tz.replace("/", "-"));
      const run = spawnSync(process.execPath, ["-e", script, dir], {
        env: { ...process.env, TZ: tz },
        encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout);
      assert.equal(result.sprintFile, "2026-12-boundary.md", tz);
      assert.equal(result.started, "2026-12-31", tz);
      assert.equal(result.sprintFile.slice(0, 7), result.started.slice(0, 7), tz);
      assert.match(result.content, /^started: 2026-12-31$/m, tz);
    }
  });

  it("derives both filename month and started day from the UTC date at a month rollover (TZ-boundary)", () => {
    // 2027-01-01T00:30:00Z is still 2026-12-31 16:30 in Los Angeles (UTC-8),
    // while UTC and KST (UTC+9) are already on 2027-01-01.
    const today = new Date("2027-01-01T00:30:00Z");
    const script = [
      "const path = require('path');",
      `const { createSprintFile } = require(${JSON.stringify(path.join(SKILL_SCRIPTS, "sprint-init.js"))});`,
      "const result = createSprintFile({",
      "  topic: 'rollover', milestone: 'M',",
      `  sprintsDir: process.argv[1], today: new Date(${JSON.stringify(today.toISOString())}),`,
      "});",
      "process.stdout.write(JSON.stringify({",
      "  sprintFile: path.basename(result.sprintFile),",
      "  started: result.started,",
      "  content: result.content,",
      "}));",
    ].join("\n");

    for (const tz of ["UTC", "Asia/Seoul", "America/Los_Angeles"]) {
      const dir = path.join(tmpDir, `rollover-${tz.replace("/", "-")}`);
      const run = spawnSync(process.execPath, ["-e", script, dir], {
        env: { ...process.env, TZ: tz },
        encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stderr);
      const result = JSON.parse(run.stdout);
      assert.equal(result.sprintFile, "2027-01-rollover.md", tz);
      assert.equal(result.started, "2027-01-01", tz);
      assert.equal(result.sprintFile.slice(0, 7), result.started.slice(0, 7), tz);
      assert.match(result.content, /^started: 2027-01-01$/m, tz);
    }
  });

  it("writes sprint file and returns structured result", () => {
    const result = createSprintFile({
      topic: "auth-system",
      milestone: "Sprint W13",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.equal(result.action, "sprint-init");
    assert.equal(result.created, true);
    assert.equal(result.existingFile, false);
    assert.ok(!("component" in result));
    assert.equal(result.sprintFile, path.join(tmpDir, "2026-04-auth-system.md"));

    const written = fs.readFileSync(result.sprintFile, "utf-8");
    assert.equal(written, result.content);
    assert.match(written, /due: TBD\n---/);
    assert.match(written, /^## Plan$/m);
    assert.doesNotMatch(written, /^- \[ \]/m);
  });

  it("handles special characters in the topic (filename is slugified, title kept)", () => {
    const result = createSprintFile({
      topic: "OAuth2 / PKCE (v2)",
      milestone: "Sprint W15",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });
    assert.ok(fs.existsSync(result.sprintFile));
    assert.match(path.basename(result.sprintFile), /^2026-04-.*\.md$/);
    assert.doesNotMatch(path.basename(result.sprintFile), /[\/()]/);
    assert.match(result.content, /OAuth2 \/ PKCE \(v2\)|oauth2/i);
  });

  it("creates distinct sprint files for distinct Korean topics in the same month", () => {
    const today = new Date("2026-04-05T09:00:00Z");
    const first = createSprintFile({
      topic: "인증 시스템",
      milestone: "인증 시스템",
      sprintsDir: tmpDir,
      today,
    });
    const second = createSprintFile({
      topic: "결제 시스템",
      milestone: "결제 시스템",
      sprintsDir: tmpDir,
      today,
    });

    assert.notEqual(first.sprintFile, second.sprintFile);
    assert.equal(path.basename(first.sprintFile), "2026-04-sprint-59d950c5.md");
    assert.equal(path.basename(second.sprintFile), "2026-04-sprint-02d8de12.md");
    assert.ok(fs.existsSync(first.sprintFile));
    assert.ok(fs.existsSync(second.sprintFile));
    assert.match(first.content, /^# 인증 시스템$/m);
    assert.match(second.content, /^# 결제 시스템$/m);
  });

  it("creates distinct sprint files for mixed-script topics sharing an ASCII token", () => {
    const today = new Date("2026-04-05T09:00:00Z");
    const first = createSprintFile({
      topic: "v2 인증 시스템",
      milestone: "v2 인증 시스템",
      sprintsDir: tmpDir,
      today,
    });
    const second = createSprintFile({
      topic: "v2 결제 시스템",
      milestone: "v2 결제 시스템",
      sprintsDir: tmpDir,
      today,
    });

    assert.notEqual(first.sprintFile, second.sprintFile);
    assert.match(path.basename(first.sprintFile), /^2026-04-v2-[0-9a-f]{8}\.md$/);
    assert.match(path.basename(second.sprintFile), /^2026-04-v2-[0-9a-f]{8}\.md$/);
    assert.ok(fs.existsSync(first.sprintFile));
    assert.ok(fs.existsSync(second.sprintFile));
    assert.match(first.content, /^# v2 인증 시스템$/m);
    assert.match(second.content, /^# v2 결제 시스템$/m);
  });

  it("never reads GitHub: no milestone seeding since #445", () => {
    const result = createSprintFile({
      topic: "no-network",
      milestone: "Sprint W16",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.equal(result.due, "TBD");
    assert.match(result.content, /^milestone: "Sprint W16"$/m);
  });

  it("quotes milestone values and rejects newlines or quotes before writing", () => {
    const base = {
      milestone: "Fix #123 login",
      started: "2026-04-05",
      due: "TBD",
      topic: "Fix #123 login",
    };
    const content = buildSprintContent(base);
    assert.match(content, /^milestone: "Fix #123 login"$/m);
    const parsed = parseFrontmatter(content);
    assert.equal(parsed.milestone, "Fix #123 login");
    assert.equal(parsed.status, "active");

    for (const [label, changes] of [
      ["milestone newline", { milestone: "M\n---\nstatus: active" }],
      ["milestone quote", { milestone: 'Fix "123" login' }],
      ["topic newline", { topic: "Fix\n# heading" }],
      ["topic quote", { topic: 'Fix "123"' }],
    ]) {
      assert.throws(() => buildSprintContent({ ...base, ...changes }),
        /single line|double quotes/, label);
    }
  });

  it("round-trips a milestone containing # and refuses unsafe text before file creation", () => {
    const result = createSprintFile({
      topic: "Fix #123 login",
      milestone: "Fix #123 login",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });
    const parsed = parseFrontmatter(fs.readFileSync(result.sprintFile, "utf-8"));
    assert.equal(parsed.milestone, "Fix #123 login");
    assert.equal(parsed.status, "active");

    const before = snapshot(tmpDir);
    for (const [topic, milestone, message] of [
      ["line\nbreak", "M", /single line/],
      ["ok", "M\n---\nstatus: active", /single line/],
      ['unclosed "quote', "M", /double quotes/],
      ["ok", 'unclosed "quote', /double quotes/],
      ["back\\slash", "M", /backslashes/],
      ["ok", "C:\\", /backslashes/],
    ]) {
      assert.throws(() => createSprintFile({
        topic,
        milestone,
        sprintsDir: tmpDir,
        today: new Date("2026-05-05T09:00:00Z"),
      }), message);
    }
    assert.deepEqual(snapshot(tmpDir), before);
  });

  it("generates sprint files that pass the doctor shape check (#339)", () => {
    for (const topic of ["empty", "milestone"]) {
      const repoRoot = path.join(tmpDir, topic);
      const backlogPath = path.join(repoRoot, ".dev-backlog");
      const result = createSprintFile({
        topic,
        milestone: topic,
        repoRoot,
        sprintsDir: path.join(backlogPath, "sprints"),
      });
      const shape = checkSprintShape({
        repoRoot,
        backlogPath,
        activePath: result.sprintFile,
        activeStatus: "pass",
      });

      assert.equal(shape.status, "pass", shape.detail.summary);
    }
  });

  it("omits spec fields in the written file when none were requested (B3, #426)", () => {
    const result = createSprintFile({
      topic: "cold-adopter",
      milestone: "M",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    const written = fs.readFileSync(result.sprintFile, "utf-8");
    assert.match(written, /due: TBD\n---/);
    assert.doesNotMatch(written, /^objectives:/m);
    assert.doesNotMatch(written, /^component:/m);
  });

  it("writes a backslash-ending component that sprint-state reads back, next to a legacy file", () => {
    const backlogDir = path.join(tmpDir, ".dev-backlog");
    const sprintsDir = path.join(backlogDir, "sprints");
    // Legacy writer output: the value sat verbatim inside double quotes.
    fs.mkdirSync(sprintsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sprintsDir, "2026-04-01-legacy.md"),
      '---\nmilestone: "M"\nstatus: active\nstarted: 2026-04-01\ndue: TBD\ncomponent: "legacy\\"\n---\n\n# legacy\n'
    );
    const result = createSprintFile({
      topic: "fresh",
      milestone: "M",
      component: "fresh\\",
      sprintsDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });
    assert.equal(result.created, true);

    const state = readSprintState({ backlogDir });
    assert.deepEqual(
      state.active_sprints.map((record) => parseFrontmatter(fs.readFileSync(record.path, "utf-8")).component).sort(),
      ["fresh\\", "legacy\\"]
    );
  });

  it("accepts any --component string with no spec/ present and reads nothing there (#426)", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    const readPaths = [];
    const result = createSprintFile({
      topic: "no-axis",
      milestone: "M",
      component: "not-a-declared-capability",
      sprintsDir,
      today: new Date("2026-04-05T09:00:00Z"),
      fileExists: (candidate) => {
        readPaths.push(candidate);
        return fs.existsSync(candidate);
      },
    });

    assert.equal(result.created, true);
    assert.equal(result.component, "not-a-declared-capability");
    assert.match(result.content, /^component: "not-a-declared-capability"$/m);
    assert.equal(readPaths.some((candidate) => candidate.includes(`${path.sep}spec${path.sep}`)), false);
  });

  it("refuses direct component + scope input before effects (#331)", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    assert.throws(() => createSprintFile({
      topic: "two-axes",
      milestone: "M",
      component: "sprint-execution",
      scope: ["src/**"],
      sprintsDir,
      repoRoot: tmpDir,
    }), /cannot be used together/);
    assert.equal(fs.existsSync(sprintsDir), false);
  });

  it("lists active sprint files sorted and excludes _context.md", () => {
    fs.writeFileSync(path.join(tmpDir, "2026-04-beta.md"), "---\nstatus: active\n---\n");
    fs.writeFileSync(path.join(tmpDir, "2026-04-alpha.md"), "---\nstatus: active\n---\n");
    fs.writeFileSync(path.join(tmpDir, "2026-04-done.md"), "---\nstatus: completed\n---\n");
    fs.writeFileSync(path.join(tmpDir, "_context.md"), "status: active\n");

    assert.deepEqual(listActiveSprintFiles(tmpDir), [
      "2026-04-alpha.md",
      "2026-04-beta.md",
    ]);
  });

  it("refuses when the new sprint scope overlaps an active track (#292)", () => {
    fs.writeFileSync(
      path.join(tmpDir, "2026-04-current.md"),
      '---\nstatus: active\nscope: ["src/auth/**"]\n---\n',
    );

    assert.throws(() => {
      createSprintFile({
        topic: "next-sprint",
        milestone: "Sprint W14",
        scope: ["src/auth/api/**"],
        sprintsDir: tmpDir,
        today: new Date("2026-04-05T09:00:00Z"),
      });
    }, /Active track overlaps on scope: 2026-04-current\.md/);
  });

  it("detects case and NFC/NFD overlap against a BOM-prefixed active track", () => {
    fs.writeFileSync(
      path.join(tmpDir, "2026-04-current.md"),
      '\uFEFF---\nstatus: active\nscope: ["src/Auth/**"]\n---\n',
    );

    assert.throws(() => {
      createSprintFile({
        topic: "next-sprint",
        milestone: "M",
        scope: ["src/auth/**"],
        sprintsDir: tmpDir,
        today: new Date("2026-04-05T09:00:00Z"),
      });
    }, /Active track overlaps on scope: 2026-04-current\.md/);
  });

  it("allows a scope track next to a component track with a cannot-prove-disjoint warning (#292, #496)", () => {
    fs.writeFileSync(
      path.join(tmpDir, "2026-04-current.md"),
      '---\nstatus: active\ncomponent: "auth-system"\n---\n',
    );

    // A scope track next to a component track is cross-axis: allowed, with a
    // cannot-prove-disjoint warning.
    const disjoint = createSprintFile({
      topic: "billing",
      milestone: "Sprint W14",
      scope: ["src/billing/**"],
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });
    assert.equal(disjoint.warnings.length, 1);
    assert.match(disjoint.warnings[0], /cannot prove disjoint/);
  });

  it("refuses equal components and allows distinct ones without a scopeless warning (#331)", () => {
    fs.writeFileSync(
      path.join(tmpDir, "2026-04-current.md"),
      '---\nstatus: active\ncomponent: "tracker-task-truth"\n---\n',
    );

    assert.throws(() => createSprintFile({
      topic: "duplicate",
      milestone: "M",
      component: "tracker-task-truth",
      sprintsDir: tmpDir,
      repoRoot: tmpDir,
    }), /Active track overlaps on scope: 2026-04-current\.md/);

    const result = createSprintFile({
      topic: "disjoint",
      milestone: "M",
      component: "sprint-execution",
      sprintsDir: tmpDir,
      repoRoot: tmpDir,
    });
    assert.equal(result.component, "sprint-execution");
    assert.deepEqual(result.warnings, []);
    assert.match(result.content, /^component: "sprint-execution"$/m);
  });

  it("rejects a --component value that cannot round-trip through frontmatter", () => {
    for (const bad of ["a\nb", "has space", 'quo"te']) {
      assert.throws(() => buildComponentFrontmatterLine(bad), /single token/);
    }
  });

  it("rejects the retired --dry-run / --json flags and a missing --milestone value (#457)", () => {
    assert.match(parseArgs(["auth", "--dry-run"]).error, /Unknown argument: --dry-run/);
    assert.match(parseArgs(["auth", "--json"]).error, /Unknown argument: --json/);
    assert.match(parseArgs(["auth", "--milestone"]).error, /Missing value for --milestone/);
    assert.match(parseArgs(["auth", "--milestone", "--scope", "src/**"]).error, /Missing value for --milestone/);
  });

  it("exits 1 and creates nothing when --component and --scope are both given (#331)", () => {
    const cli = path.join(SKILL_SCRIPTS, "sprint-init.js");
    const run = spawnSync(process.execPath, [
      cli, "probe", "--component", "one-axis", "--scope", "src/**",
    ], { cwd: tmpDir, encoding: "utf-8" });

    assert.equal(run.status, 1);
    assert.match(run.stdout, /cannot be used together/);
    assert.equal(fs.existsSync(path.join(tmpDir, ".dev-backlog")), false);
  });

  it("exits 1 and creates nothing on a retired flag (#457)", () => {
    const cli = path.join(SKILL_SCRIPTS, "sprint-init.js");
    const run = spawnSync(process.execPath, [cli, "probe", "--dry-run"], { cwd: tmpDir, encoding: "utf-8" });

    assert.equal(run.status, 1);
    assert.match(run.stdout, /Unknown argument: --dry-run/);
    assert.equal(fs.existsSync(path.join(tmpDir, ".dev-backlog")), false);
  });

  it("writes a skeleton with an empty Plan and no placeholder prose", () => {
    const result = createSprintFile({
      topic: "misc",
      milestone: "Sprint W14",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.doesNotMatch(result.content, /Order into parallel-safe batches|add issues here/);
    assert.match(fs.readFileSync(result.sprintFile, "utf-8"), /## Plan\n\n/);
  });

  it("creates a disjoint-scope second active track without refusal (#292)", () => {
    fs.writeFileSync(
      path.join(tmpDir, "2026-04-current.md"),
      '---\nstatus: active\nscope: ["src/auth/**"]\n---\n',
    );

    const result = createSprintFile({
      topic: "billing",
      milestone: "Sprint W14",
      scope: ["src/billing/**"],
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.equal(result.created, true);
    assert.deepEqual(result.warnings, []);
    const written = fs.readFileSync(result.sprintFile, "utf-8");
    assert.match(written, /^scope: \["src\/billing\/\*\*"\]$/m);
    assert.match(written, /^status: active$/m);
  });

  it("warns and allows a scopeless sprint next to a scopeless active track (#292)", () => {
    fs.writeFileSync(path.join(tmpDir, "2026-04-current.md"), "---\nstatus: active\n---\n");

    const result = createSprintFile({
      topic: "next-sprint",
      milestone: "Sprint W14",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.equal(result.created, true);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /cannot prove/);
    assert.match(result.warnings[0], /2026-04-current\.md/);
    assert.match(result.warnings[0], /2026-04-next-sprint\.md/);
  });

  it("warns and creates a component sprint next to a scopeless active track (#337)", () => {
    fs.writeFileSync(path.join(tmpDir, "2026-04-current.md"), "---\nstatus: active\n---\n");

    const result = createSprintFile({
      topic: "declared-next",
      milestone: "Sprint W14",
      component: "sprint-execution",
      sprintsDir: tmpDir,
      repoRoot: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.equal(result.created, true);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /2026-04-current\.md/);
    assert.doesNotMatch(result.warnings[0], /2026-04-declared-next\.md/);
    assert.equal(fs.existsSync(result.sprintFile), true);
  });

  it("throws when the target sprint file already exists and leaves it untouched", () => {
    fs.writeFileSync(path.join(tmpDir, "2026-04-auth-system.md"), "existing content");

    assert.throws(() => {
      createSprintFile({
        topic: "auth-system",
        milestone: "Sprint W13",
        sprintsDir: tmpDir,
        today: new Date("2026-04-05T09:00:00Z"),
      });
    }, /Sprint file already exists/);
    assert.equal(fs.readFileSync(path.join(tmpDir, "2026-04-auth-system.md"), "utf-8"), "existing content");
  });

  it("removes the temp file and leaves no sprint file when writing fails midway", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    const target = path.join(sprintsDir, "2026-04-truncated.md");
    let tempPath;

    assert.throws(() => {
      createSprintFile({
        topic: "truncated",
        milestone: "M",
        sprintsDir,
        today: new Date("2026-04-05T09:00:00Z"),
        writeFile: (file, content, options) => {
          tempPath = file;
          assert.equal(options.flag, "wx");
          assert.equal(path.dirname(file), sprintsDir);
          assert.notEqual(file, target);
          fs.writeFileSync(file, content.slice(0, 12), { flag: "wx" });
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        },
      });
    }, /ENOSPC/);

    assert.ok(tempPath);
    assert.notEqual(tempPath, target);
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(sprintsDir), []);
  });

  it("cleans up the temp file on an EEXIST publish collision without overwriting", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    fs.mkdirSync(sprintsDir, { recursive: true });
    const target = path.join(sprintsDir, "2026-04-race.md");
    fs.writeFileSync(target, "existing content");
    let tempPath;

    assert.throws(() => {
      createSprintFile({
        topic: "race",
        milestone: "M",
        sprintsDir,
        today: new Date("2026-04-05T09:00:00Z"),
        fileExists: () => false,
        writeFile: (file, content, options) => {
          tempPath = file;
          fs.writeFileSync(file, content, options);
        },
      });
    }, (error) => {
      assert.equal(error.message, `Sprint file already exists: ${target}`);
      return true;
    });

    assert.ok(tempPath);
    assert.notEqual(tempPath, target);
    assert.equal(fs.readFileSync(target, "utf-8"), "existing content");
    assert.deepEqual(fs.readdirSync(sprintsDir), [path.basename(target)]);
  });

  it("succeeds and keeps the published sprint when temp cleanup fails after publish", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    let tempPath;
    const result = createSprintFile({
      topic: "publish-cleanup",
      milestone: "M",
      sprintsDir,
      today: new Date("2026-04-05T09:00:00Z"),
      writeFile: (file, content, options) => {
        tempPath = file;
        fs.writeFileSync(file, content, options);
      },
      unlinkFile: () => {
        const error = new Error("EBUSY: resource busy or locked");
        error.code = "EBUSY";
        throw error;
      },
    });

    assert.equal(result.created, true);
    assert.equal(fs.readFileSync(result.sprintFile, "utf-8"), result.content);
    assert.ok(fs.existsSync(tempPath));
    assert.deepEqual(
      fs.readdirSync(sprintsDir).sort(),
      [path.basename(result.sprintFile), path.basename(tempPath)].sort(),
    );
  });

  it("rethrows the primary write/publish error when temp cleanup also fails", () => {
    for (const [label, primaryCode, options] of [
      ["write", "EACCES", {
        writeFile: (file, content, writeOptions) => {
          fs.writeFileSync(file, content, writeOptions);
          const error = new Error("EACCES: primary write failure");
          error.code = "EACCES";
          throw error;
        },
      }],
      ["publish", "EIO", {
        linkFile: () => {
          const error = new Error("EIO: primary publish failure");
          error.code = "EIO";
          throw error;
        },
      }],
    ]) {
      const sprintsDir = path.join(tmpDir, label);
      const cleanupError = new Error("EBUSY: cleanup failure");
      cleanupError.code = "EBUSY";
      assert.throws(() => {
        createSprintFile({
          topic: "primary-error",
          milestone: "M",
          sprintsDir,
          today: new Date("2026-04-05T09:00:00Z"),
          ...options,
          unlinkFile: () => { throw cleanupError; },
        });
      }, (error) => {
        assert.equal(error.code, primaryCode, label);
        assert.match(error.message, /primary (write|publish) failure/, label);
        assert.doesNotMatch(error.message, /cleanup failure/, label);
        return true;
      });
      assert.equal(fs.existsSync(path.join(sprintsDir, "2026-04-primary-error.md")), false, label);
    }
  });

  it("reports a temp-file collision as-is without deleting the unowned file", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    let tempPath;
    assert.throws(() => {
      createSprintFile({
        topic: "temp-collision",
        milestone: "M",
        sprintsDir,
        today: new Date("2026-04-05T09:00:00Z"),
        writeFile: (file, content, options) => {
          tempPath = file;
          fs.writeFileSync(file, "unowned temp content", options);
          const error = new Error("EEXIST: temp file already exists");
          error.code = "EEXIST";
          throw error;
        },
        unlinkFile: () => {
          throw new Error("unowned temp file must not be unlinked");
        },
      });
    }, (error) => {
      assert.equal(error.code, "EEXIST");
      assert.match(error.message, /temp file already exists/);
      assert.doesNotMatch(error.message, /Sprint file already exists/);
      return true;
    });

    assert.equal(fs.readFileSync(tempPath, "utf-8"), "unowned temp content");
    assert.equal(fs.existsSync(path.join(sprintsDir, "2026-04-temp-collision.md")), false);
  });

  it("creates a long-topic sprint without exceeding filename limits", () => {
    const result = createSprintFile({
      topic: "a".repeat(225),
      milestone: "M",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.ok(Buffer.byteLength(path.basename(result.sprintFile), "utf8") <= 255);
    assert.equal(fs.readFileSync(result.sprintFile, "utf-8"), result.content);
    assert.deepEqual(fs.readdirSync(tmpDir), [path.basename(result.sprintFile)]);
  });

  it("refuses a dangling symlink sprint path without following it", (t) => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    fs.mkdirSync(sprintsDir, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sprint-init-link-target-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const target = path.join(outside, "escaped.md");
    const link = path.join(sprintsDir, "2026-04-auth-system.md");
    try {
      fs.symlinkSync(target, link);
    } catch (error) {
      if (process.platform === "win32" && error.code === "EPERM") {
        t.skip("Windows symlink privilege unavailable");
        return;
      }
      throw error;
    }

    assert.throws(() => {
      createSprintFile({
        topic: "auth-system",
        milestone: "Sprint W13",
        sprintsDir,
        today: new Date("2026-04-05T09:00:00Z"),
      });
    }, /symbolic link/);
    assert.equal(fs.existsSync(target), false);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
  });

  it("refuses a live symlink sprint path and leaves its target untouched", (t) => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    fs.mkdirSync(sprintsDir, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sprint-init-live-link-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const target = path.join(outside, "target.md");
    fs.writeFileSync(target, "outside content\n");
    const link = path.join(sprintsDir, "2026-04-auth-system.md");
    try {
      fs.symlinkSync(target, link);
    } catch (error) {
      if (process.platform === "win32" && error.code === "EPERM") {
        t.skip("Windows symlink privilege unavailable");
        return;
      }
      throw error;
    }

    assert.throws(() => {
      createSprintFile({
        topic: "auth-system",
        milestone: "Sprint W13",
        sprintsDir,
        today: new Date("2026-04-05T09:00:00Z"),
      });
    }, /symbolic link/);
    assert.equal(fs.readFileSync(target, "utf-8"), "outside content\n");
    assert.ok(fs.lstatSync(link).isSymbolicLink());
  });

  it("refuses unsupported scope syntax before creating directories", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    assert.throws(() => {
      createSprintFile({
        topic: "bad-scope",
        milestone: "M",
        scope: ["src/**/*.ts"],
        sprintsDir,
        today: new Date("2026-04-05T09:00:00Z"),
      });
    }, /--scope accepts directory prefixes only/);
    assert.equal(fs.existsSync(path.join(tmpDir, ".dev-backlog")), false);
  });

  it("does not overwrite a file that appears after the existence check", () => {
    const sprintsDir = path.join(tmpDir, ".dev-backlog", "sprints");
    fs.mkdirSync(sprintsDir, { recursive: true });
    const target = path.join(sprintsDir, "2026-04-race.md");
    fs.writeFileSync(target, "existing content");

    assert.throws(() => {
      createSprintFile({
        topic: "race",
        milestone: "M",
        sprintsDir,
        today: new Date("2026-04-05T09:00:00Z"),
        fileExists: () => false,
      });
    }, /Sprint file already exists/);
    assert.equal(fs.readFileSync(target, "utf-8"), "existing content");
  });

  it("creates sprintsDir when it does not exist", () => {
    const nested = path.join(tmpDir, "deep", "sprints");

    createSprintFile({
      topic: "setup",
      milestone: "Sprint W15",
      sprintsDir: nested,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    assert.ok(fs.existsSync(nested));
    const files = fs.readdirSync(nested);
    assert.equal(files.length, 1);
    assert.match(files[0], /^2026-04-setup\.md$/);
  });

  it("produces frontmatter compatible with find_active_sprint", () => {
    const result = createSprintFile({
      topic: "compat-check",
      milestone: "Sprint W15",
      sprintsDir: tmpDir,
      today: new Date("2026-04-05T09:00:00Z"),
    });

    const content = fs.readFileSync(result.sprintFile, "utf-8");
    // Frontmatter must have status: active on its own line (what find_active_sprint greps for)
    assert.match(content, /^status: active$/m);
    assert.doesNotMatch(content, /^objectives:/m);
    assert.doesNotMatch(content, /^component:/m);
  });

});
