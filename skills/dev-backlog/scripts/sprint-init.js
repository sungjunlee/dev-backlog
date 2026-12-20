#!/usr/bin/env node
/**
 * Generate an empty sprint file skeleton. Filename: YYYY-MM-<topic>.md
 *
 * Usage: ./scripts/sprint-init.js "auth-system"
 *        ./scripts/sprint-init.js "auth-system" --milestone "Sprint W13"
 *        ./scripts/sprint-init.js "auth-system" --component "sprint-execution"
 *        ./scripts/sprint-init.js "auth-system" --scope "src/auth/**"
 *
 * Milestone defaults to topic. Plan is empty (#445). Overlap uses shared
 * scopesOverlap (#292). Nothing reads spec/; `--component` is a free string
 * (#426); `objectives:` is never emitted.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { withFileLock, slugify, sprintScopeKey, scopesOverlap, normalizeScopePrefix } = require("./lib");
const { defaultSprintsDir } = require("./execution-root.js");
const { parseFrontmatter, findActiveSprintFiles } = require("./sprint-state.js");

const USAGE = 'Usage: sprint-init.js "topic" [--milestone "Milestone Name"] [--component "slug" | --scope "dir/**[,dir/**]"]';

function parseTrackAxis(args) {
  const componentIdx = args.indexOf("--component");
  const scopeIdx = args.indexOf("--scope");
  const component = componentIdx === -1 ? undefined : args[componentIdx + 1];
  const rawScope = scopeIdx === -1 ? undefined : args[scopeIdx + 1];
  if (componentIdx !== -1 && (!component || component.startsWith("--"))) {
    return { error: `Missing value for --component. ${USAGE}` };
  }
  if (scopeIdx !== -1 && (!rawScope || rawScope.startsWith("--"))) {
    return { error: `Missing value for --scope. ${USAGE}` };
  }
  if (componentIdx !== -1 && scopeIdx !== -1) {
    return { error: "--component and --scope cannot be used together; declare one track axis." };
  }
  if (componentIdx !== -1) return { component };
  if (scopeIdx !== -1) {
    const scope = rawScope.split(",").map((glob) => glob.trim()).filter(Boolean);
    if (scope.length === 0 || scope.some((glob) => normalizeScopePrefix(glob) === null)) {
      return { error: "--scope accepts directory prefixes only: dir, dir/, dir/*, dir/**." };
    }
    return { scope };
  }
  return {};
}

function parseArgs(args) {
  if (!args.length) return { error: USAGE };
  const topic = args[0];
  if (topic.startsWith("--")) return { error: USAGE };

  const KNOWN_FLAGS = ["--milestone", "--component", "--scope"];
  for (let i = 1; i < args.length; i += 1) {
    if (args[i].startsWith("--") && !KNOWN_FLAGS.includes(args[i])) {
      return { error: `Unknown argument: ${args[i]}. ${USAGE}` };
    }
    if (KNOWN_FLAGS.includes(args[i])) i += 1;
  }

  // Explicit only (D2): the track axis is never inferred from touched paths.
  const trackAxis = parseTrackAxis(args);
  if (trackAxis.error) return trackAxis;

  let milestone = topic;
  const msIdx = args.indexOf("--milestone");
  if (msIdx !== -1) {
    if (!args[msIdx + 1] || args[msIdx + 1].startsWith("--")) {
      return { error: `Missing value for --milestone. ${USAGE}` };
    }
    milestone = args[msIdx + 1];
  }
  return { topic, milestone, ...trackAxis };
}

// component: only when --component is given (#426). Reject tokens that cannot
// round-trip through frontmatter (whitespace, quotes, newlines).
const COMPONENT_RE = /^[^\s"]+$/;
function buildComponentFrontmatterLine(component) {
  if (!component) return "";
  if (!COMPONENT_RE.test(component)) {
    throw new Error(`--component must be a single token without whitespace or quotes; got ${JSON.stringify(component)}`);
  }
  // A backslash would escape the closing double quote, so such a value is
  // single-quoted instead (no escapes there; a literal ' is doubled).
  if (component.includes("\\")) return `component: '${component.replace(/'/g, "''")}'\n`;
  return `component: "${component}"\n`;
}

// Milestone and topic must stay single-line and round-trip through the quoted
// frontmatter scalar (no newlines, double quotes, or backslashes; the parser
// treats a backslash in double quotes as escaping the next character).
function validateSprintText(label, value) {
  if (typeof value !== "string" || /[\r\n]/.test(value)) {
    throw new Error(`${label} must be a single line (no newline characters).`);
  }
  if (value.includes('"')) {
    throw new Error(`${label} must not contain double quotes; got ${JSON.stringify(value)}`);
  }
  if (value.includes("\\")) {
    throw new Error(`${label} must not contain backslashes; got ${JSON.stringify(value)}`);
  }
}

// scope: emitted only when --scope is given (D2); absent scope is never an error.
function buildScopeFrontmatterLine(scope) {
  if (!Array.isArray(scope) || scope.length === 0) return "";
  return `scope: [${scope.map((glob) => `"${glob}"`).join(", ")}]\n`;
}

function buildSprintContent({ milestone, started, due, topic, component, scope }) {
  validateSprintText("milestone", milestone);
  validateSprintText("topic", topic);
  const componentLine = buildComponentFrontmatterLine(component);
  const scopeLine = buildScopeFrontmatterLine(scope);

  return `---
milestone: "${milestone}"
status: active
started: ${started}
due: ${due}
${scopeLine}${componentLine}---

# ${topic}

## Goal
[One sentence: what's true when this sprint is done]

## Plan


## Running Context
[Decisions and discoveries that carry across tasks in this sprint]

## Progress
[Timestamped log — update at end of each session/batch]
  `;
}

function listActiveSprintFiles(sprintsDir) {
  return findActiveSprintFiles(sprintsDir).map((filePath) => path.basename(filePath));
}

// Overlap is the one shared scopesOverlap predicate. A scopeless track in a
// multi-track portfolio cannot be proven disjoint — warn-and-allow.
function checkTrackDisjointness({ sprintsDir, component, scope, newTrackFile = "new sprint" }) {
  const activeTracks = listActiveSprintFiles(sprintsDir).map((file) => ({
    file,
    frontmatter: parseFrontmatter(fs.readFileSync(path.join(sprintsDir, file), "utf-8")),
  }));
  const newFrontmatter = component
    ? { component }
    : (Array.isArray(scope) && scope.length ? { scope } : {});

  const conflict = activeTracks.find(
    (track) => scopesOverlap(newFrontmatter, track.frontmatter)
  );
  if (conflict) {
    throw new Error(
      `Active track overlaps on scope: ${conflict.file}. `
      + "Give the new sprint a disjoint component:/scope: or close the conflicting track first."
    );
  }

  const allTracks = [...activeTracks, { file: newTrackFile, frontmatter: newFrontmatter }];
  const unknown = allTracks.filter((track) => {
    const key = sprintScopeKey(track.frontmatter);
    return key.kind === "none" || key.kind === "unknown" || key.unknown;
  }).map((track) => track.file);
  const crossAxis = allTracks.some((track) => sprintScopeKey(track.frontmatter).kind === "component")
    && allTracks.some((track) => sprintScopeKey(track.frontmatter).kind === "scope");
  if (activeTracks.length >= 1 && (unknown.length > 0 || crossAxis)) {
    const namedFiles = unknown.length > 0 ? unknown : allTracks.map((track) => track.file);
    return [
      `Active tracks cannot prove disjoint: ${namedFiles.join(", ")}. `
      + "Use one supported scope axis across tracks (backlog-doctor will warn).",
    ];
  }
  return [];
}

function lstatIfPresent(targetPath, fsApi = fs) {
  try {
    return fsApi.lstatSync(targetPath);
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    throw error;
  }
}

// A fresh repository may have neither path. Any existing execution root or
// sprints path must be a real directory before mkdir/write can run.
function validateSprintDestination(sprintsDir, fsApi = fs) {
  const executionRoot = path.dirname(sprintsDir);
  for (const [targetPath, label] of [
    [executionRoot, "execution root"],
    [sprintsDir, "sprints"],
  ]) {
    const stat = lstatIfPresent(targetPath, fsApi);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Refusing unsafe ${label} path: ${targetPath} must be a real directory.`);
    }
  }
}

// Derive the frontmatter day and filename month from the same UTC calendar
// date so timezone offsets can never split `started` from the YYYY-MM prefix.
function deriveSprintDates(today = new Date()) {
  const started = today.toISOString().slice(0, 10);
  return {
    started,
    datePrefix: started.slice(0, 7),
  };
}

function createSprintFile({
  topic, milestone, component, scope,
  sprintsDir = defaultSprintsDir(),
  today = new Date(),
  fileExists = fs.existsSync,
  mkdir = (dir) => fs.mkdirSync(dir, { recursive: true }),
  writeFile = fs.writeFileSync,
  linkFile = fs.linkSync,
  unlinkFile = fs.unlinkSync,
}) {
  if (component && Array.isArray(scope) && scope.length) {
    throw new Error("--component and --scope cannot be used together; declare one track axis.");
  }
  if (Array.isArray(scope) && scope.some((glob) => normalizeScopePrefix(glob) === null)) {
    throw new Error("--scope accepts directory prefixes only: dir, dir/, dir/*, dir/**.");
  }
  validateSprintDestination(sprintsDir);

  const { started, datePrefix } = deriveSprintDates(today);
  const topicSlug = slugify(topic) || "sprint";
  const sprintFile = path.join(sprintsDir, `${datePrefix}-${topicSlug}.md`);
  // `due:` is human-owned (#445): sprint-init never reads GitHub.
  const due = "TBD";
  const content = buildSprintContent({ milestone, started, due, topic, component, scope });
  mkdir(sprintsDir);
  validateSprintDestination(sprintsDir);
  const warnings = withFileLock(path.join(sprintsDir, ".sprint-init.lock"), () => {
    validateSprintDestination(sprintsDir);
    const linkStat = lstatIfPresent(sprintFile);
    if (linkStat && linkStat.isSymbolicLink()) {
      throw new Error(`Refusing unsafe sprint file path: ${sprintFile} must not be a symbolic link.`);
    }
    if (fileExists(sprintFile)) {
      throw new Error(`Sprint file already exists: ${sprintFile}`);
    }

    const warnings = checkTrackDisjointness({
      sprintsDir, component, scope, newTrackFile: path.basename(sprintFile),
    });

    // Write the full content to a short, unique sibling temp file first, then
    // publish it exclusively with a hard link. linkSync is atomic, fails with
    // EEXIST instead of overwriting, and works on Linux and Windows (NTFS)
    // when source and destination share a filesystem (same directory here).
    const tempFile = path.join(
      sprintsDir,
      `.sprint-init-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`,
    );
    let tempCreated = false;
    let published = false;
    let primaryError;
    try {
      try {
        writeFile(tempFile, content, { flag: "wx" });
        tempCreated = true;
      } catch (error) {
        // An EEXIST here means the temp path already existed and is not ours;
        // any other failure may still have created a partial temp file.
        if (!error || error.code !== "EEXIST") tempCreated = true;
        throw error;
      }
      try {
        linkFile(tempFile, sprintFile);
        published = true;
      } catch (error) {
        if (error && error.code === "EEXIST") {
          throw new Error(`Sprint file already exists: ${sprintFile}`);
        }
        throw error;
      }
    } catch (error) {
      primaryError = error;
    }
    if (tempCreated) {
      try {
        unlinkFile(tempFile);
      } catch (error) {
        // Preserve the primary error, and never fail an already-published
        // sprint because best-effort temp cleanup failed (e.g. EBUSY/EPERM).
        if (!published && !primaryError) throw error;
      }
    }
    if (primaryError) throw primaryError;
    return warnings;
  });

  return {
    action: "sprint-init",
    topic,
    milestone,
    sprintFile,
    started,
    due,
    existingFile: false,
    created: true,
    ...(component ? { component } : {}),
    warnings,
    content,
  };
}

function printResult(result) {
  for (const warning of result.warnings || []) {
    console.log(`Warning: ${warning}`);
  }
  console.log("The Plan is empty: add `- [ ] #N Title` items for the work this track carries.");
  console.log(`Created: ${result.sprintFile}\n`);
  console.log(result.content);
}

function main() {
  const args = process.argv.slice(2);
  const parsed = parseArgs(args);
  if (parsed.error) {
    console.log(parsed.error);
    process.exit(1);
  }
  try {
    printResult(createSprintFile(parsed));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  buildComponentFrontmatterLine,
  buildScopeFrontmatterLine,
  buildSprintContent,
  listActiveSprintFiles,
  checkTrackDisjointness,
  validateSprintDestination,
  deriveSprintDates,
  createSprintFile,
  printResult,
};
