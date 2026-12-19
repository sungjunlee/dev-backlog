/** Shared library for dev-backlog Node scripts. */

const crypto = require("crypto");
const fs = require("node:fs");
const os = require("node:os");
const { performance } = require("node:perf_hooks");
const { DEFAULT_BACKLOG_DIR } = require("./execution-root.js");

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function isWindowsContention(error) {
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error.code);
}

function pauseUntil(deadline) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return false;
  Atomics.wait(sleeper, 0, 0, Math.min(25, remaining));
  return true;
}

function readLock(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Expected a regular lock file: ${file}`);
  try {
    const raw = fs.readFileSync(file, "utf8");
    let owner;
    try {
      owner = JSON.parse(raw);
    } catch {
      // Another process may still be writing after opening with wx.
    }
    return { raw, owner, mtime: stat.mtimeMs };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function lockAge(lock) {
  const createdAt = lock.owner?.createdAt;
  const since = typeof createdAt === "number" ? createdAt : Date.parse(createdAt);
  return Date.now() - (Number.isFinite(since) ? since : lock.mtime);
}

function isStaleLock(lock, staleMs) {
  const { pid, host } = lock.owner || {};
  if (host === os.hostname() && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code === "ESRCH") return true;
      // A local process we lack permission to signal still exists.
      if (error.code === "EPERM") return false;
    }
  }
  return lockAge(lock) > staleMs;
}

function removeLock(file, raw, deadline) {
  for (;;) {
    try {
      // Recheck on each retry. A failed initial write has no complete token.
      if (raw !== undefined && readLock(file)?.raw !== raw) return;
      fs.unlinkSync(file);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (!isWindowsContention(error)) throw error;
      if (!pauseUntil(deadline)) return;
    }
  }
}

// Serialize release and recovery across the token check and unlink. The
// short-lived guard itself releases directly to avoid infinite recursion.
function removeUnderGuard(file, raw, deadline, staleMs) {
  const guard = file + ".reap";
  const guardRaw = acquireLock(guard, deadline, staleMs);
  try {
    removeLock(file, raw, deadline);
  } finally {
    removeLock(guard, guardRaw, deadline);
  }
}

function acquireLock(file, deadline, staleMs) {
  const host = os.hostname();
  const token = crypto.randomUUID();
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(file, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST" && !isWindowsContention(error)) throw error;
      let lock;
      try {
        lock = readLock(file);
      } catch (readError) {
        if (!isWindowsContention(readError)) throw readError;
        error = readError;
      }
      if (performance.now() >= deadline) {
        const age = lock ? Math.round(lockAge(lock)) + "ms" : "unknown";
        const pid = lock?.owner?.pid ?? "unknown";
        throw new Error(`Timed out waiting for lock: ${file} (pid=${pid}, age=${age})`, { cause: error });
      }
      if (lock && isStaleLock(lock, staleMs)) {
        removeUnderGuard(file, lock.raw, deadline, staleMs);
      } else {
        pauseUntil(deadline);
      }
      continue;
    }

    const raw = JSON.stringify({ pid: process.pid, host, token, createdAt: Date.now() });
    try {
      try {
        fs.writeFileSync(fd, raw);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      removeLock(file, undefined, deadline);
      throw error;
    }
    return raw;
  }
}

// Synchronous CLI critical sections only. The parent directory must already exist.
function withFileLock(file, run, { timeoutMs = 30000, staleMs = 3600000 } = {}) {
  const raw = acquireLock(file, performance.now() + timeoutMs, staleMs);
  try {
    return run();
  } finally {
    try {
      removeUnderGuard(file, raw, performance.now() + timeoutMs, staleMs);
    } catch (error) {
      // Contention on the guard itself must not mask the action's result.
      if (!isWindowsContention(error.cause ?? error)) throw error;
    }
  }
}

const GH_EXEC_DEFAULTS = Object.freeze({
  encoding: "utf-8",
  maxBuffer: 50 * 1024 * 1024,
});
// Plan refs are task refs in the declared authority and nothing else: `#N`, N >= 1.
const ISSUE_REF_RE = /^#([1-9]\d*)$/;
const PLAN_CHECKBOX_RE = /^- \[( |~|x)\] (\S+)(?:\s+(.*))?$/;

/** `#N` -> task identity, or null. The one plan-ref parser. */
function parseIssueRef(text) {
  const match = typeof text === "string" ? text.match(ISSUE_REF_RE) : null;
  if (!match) return null;
  const id = match[1];
  return { id, ref: `#${id}`, issue_number: Number(id) };
}

/** One Plan line -> `{ checkboxState, identity, title }`, or null. */
function parsePlanCheckbox(line) {
  const match = typeof line === "string" ? line.match(PLAN_CHECKBOX_RE) : null;
  if (!match) return null;
  const identity = parseIssueRef(match[2]);
  if (!identity) return null;
  return { checkboxState: match[1], identity, title: (match[3] || "").trim() };
}

/** Strip one leading UTF-8 BOM (U+FEFF) from text. */
function stripBom(text) {
  return String(text ?? "").replace(/^\uFEFF/, "");
}

function hasNonAsciiLetterOrDigit(text) {
  for (const char of text) {
    if (char.codePointAt(0) > 0x7f && /[\p{L}\p{N}]/u.test(char)) return true;
  }
  return false;
}

// Canonical spelling for the hash fallback: trim, collapse whitespace, and
// lowercase so trivially different spellings of one topic share one slug.
function slugHash(text) {
  const canonical = text.trim().replace(/\s+/g, " ").toLowerCase();
  return crypto.createHash("sha1").update(canonical).digest("hex").slice(0, 8);
}

/**
 * Deterministic ASCII filename slug.
 * NFC-normalize, then keep ASCII letters/digits with single-hyphen separators.
 * Pure-ASCII inputs keep their historical output. Mixed-script topics that
 * dropped non-ASCII letters/digits (e.g. "v2 인증 시스템") append
 * `-<sha1(canonical NFC text)[0..8]>` so distinct topics never collide on one
 * filename. Text with no ASCII letters/digits returns `sprint-<sha8>`; empty or
 * whitespace-only input still returns "".
 */
function slugify(text) {
  const nfcText = stripBom(text == null ? "" : text).normalize("NFC");
  const ascii = nfcText
    .replace(/[^a-zA-Z0-9]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
  if (ascii) {
    return hasNonAsciiLetterOrDigit(nfcText) ? `${ascii}-${slugHash(nfcText)}` : ascii;
  }
  if (!nfcText.trim()) return "";
  return `sprint-${slugHash(nfcText)}`;
}

// Comparison key for component/scope overlap: canonical composition + simple
// lowercase for NFC/NFD spellings and common APFS/Windows case aliases.
// Display values stay untouched.
function normalizeComparisonText(text) {
  return text.normalize("NFC").toLowerCase();
}

function stripQuotes(text) {
  if (text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1);
  if (text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}
function parseInlineArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];

  const items = [];
  let current = "";
  let quote = null;
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (quote === "'") {
      if (char === "'" && inner[index + 1] === "'") {
        current += "''";
        index += 1;
      } else {
        if (char === "'") quote = null;
        current += char;
      }
      continue;
    }
    if (quote === '"') {
      if (char === "\\" && index + 1 < inner.length) {
        current += char + inner[index + 1];
        index += 1;
      } else {
        if (char === '"') quote = null;
        current += char;
      }
      continue;
    }
    if ((char === "'" || char === '"') && current.trim() === "") {
      quote = char;
      current += char;
    } else if (char === ",") {
      items.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  items.push(current.trim());
  while (items.length > 0 && items[items.length - 1] === "") items.pop();
  return items.map((part) => stripQuotes(part));
}
function stripYamlSeparationComment(raw) {
  let quote = null;
  const firstNonSpace = raw.search(/\S/);
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quote === "'") {
      if (char === "'" && raw[index + 1] === "'") index += 1;
      else if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\" && index + 1 < raw.length) index += 1;
      else if (char === '"') quote = null;
      continue;
    }
    const previousNonSpace = raw.slice(0, index).trimEnd().at(-1);
    if ((char === "'" || char === '"') &&
        (index === firstNonSpace || previousNonSpace === "[" || previousNonSpace === ",")) {
      quote = char;
      continue;
    }
    if (char === "#" && index > 0 && /[ \t]/.test(raw[index - 1])) {
      return raw.slice(0, index);
    }
  }
  return raw;
}
function parseYamlScalar(raw) {
  const value = stripYamlSeparationComment(raw).trim();
  if (!value) return "";
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return stripQuotes(value);
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    return parseInlineArray(value);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    return Number(value);
  }
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}
function isBlockScalarValue(raw) {
  const value = stripYamlSeparationComment(raw).trim();
  return /^(?:(?:[&!]\S+)\s+)*(?:[>|](?:[1-9][+-]?|[+-][1-9]?)?)$/.test(value);
}
// Index of the quote that closes a quoted scalar in `text`, or -1 if it stays open.
function quotedScalarCloseIndex(text, quote, start = 0) {
  for (let index = start; index < text.length; index += 1) {
    if (quote === "'" && text[index] === "'" && text[index + 1] === "'") {
      index += 1;
    } else if (quote === '"' && text[index] === "\\" && index + 1 < text.length) {
      index += 1;
    } else if (text[index] === quote) {
      return index;
    }
  }
  return -1;
}
const DANGEROUS_YAML_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasOwn(object, key) {
  return object != null && Object.prototype.hasOwnProperty.call(object, key);
}

const YAML_SIMPLE_KEY_ESCAPES = new Map([
  ["0", "\0"], ["a", "\x07"], ["b", "\b"], ["t", "\t"], ["\t", "\t"], ["n", "\n"],
  ["v", "\v"], ["f", "\f"], ["r", "\r"], ["e", "\x1b"], [" ", " "], ['"', '"'],
  ["/", "/"], ["\\", "\\"], ["N", "\x85"], ["_", "\xa0"], ["L", "\u2028"], ["P", "\u2029"],
]);
const YAML_HEX_KEY_ESCAPES = new Map([["x", 2], ["u", 4], ["U", 8]]);
// Characters that cannot start a plain (unquoted) YAML scalar, so cannot start a plain key.
const YAML_PLAIN_KEY_FORBIDDEN_START = new Set("[]{},#&*!|>'\"%@`");

function defaultInvalidKeyEscapeError(escape, rawKey) {
  return `Invalid escape sequence "${escape}" in double-quoted YAML key ${rawKey} in frontmatter.`;
}

/**
 * Decode the body of a double-quoted YAML key (YAML 1.2 escapes). Keys are compared
 * decoded, so `"status"` is `status`. An unknown or malformed escape throws
 * instead of leaving a key whose identity this parser and a real YAML parser would
 * disagree on.
 */
function decodeDoubleQuotedYamlKey(inner, rawKey, invalidKeyEscapeError) {
  let out = "";
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const code = inner[index + 1];
    if (code !== undefined && YAML_SIMPLE_KEY_ESCAPES.has(code)) {
      out += YAML_SIMPLE_KEY_ESCAPES.get(code);
      index += 1;
      continue;
    }
    const width = code === undefined ? undefined : YAML_HEX_KEY_ESCAPES.get(code);
    const hex = width === undefined ? "" : inner.slice(index + 2, index + 2 + width);
    const codePoint = hex.length === width && /^[0-9A-Fa-f]+$/.test(hex) ? parseInt(hex, 16) : NaN;
    if (!(codePoint <= 0x10ffff)) {
      throw new Error(invalidKeyEscapeError(`\\${code ?? ""}${hex}`, rawKey));
    }
    out += String.fromCodePoint(codePoint);
    index += 1 + width;
  }
  // JSON-style surrogate halves (two \u escapes) concatenate into the literal character.
  return out;
}

/**
 * True when `raw` holds a `:` followed by whitespace or end of line outside quoted
 * scalars (top level or inside a flow sequence) and before a ` #` comment.
 */
function hasUnquotedYamlSeparator(raw) {
  let quote = null;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quote === "'") {
      if (char === "'" && raw[index + 1] === "'") index += 1;
      else if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\" && index + 1 < raw.length) index += 1;
      else if (char === '"') quote = null;
      continue;
    }
    const previousNonSpace = raw.slice(0, index).trimEnd().at(-1);
    if ((char === "'" || char === '"') &&
        (previousNonSpace === undefined || previousNonSpace === "[" || previousNonSpace === ",")) {
      quote = char;
      continue;
    }
    if (char === "#" && index > 0 && /[ \t]/.test(raw[index - 1])) return false;
    if (char === ":" && (index + 1 === raw.length || /[ \t]/.test(raw[index + 1]))) return true;
  }
  return false;
}

/**
 * Recognize one `key: value` mapping header. Returns null for any line that is not
 * a mapping header (sequence items, flow collections, explicit `?` keys, stray text).
 * Plain keys follow YAML: anything up to the first `:` followed by whitespace or end
 * of line (dots, slashes, spaces, non-ASCII all allowed), except that a key made only
 * of `[A-Za-z0-9_-]` ends at its first colon (legacy compact `key:value`).
 * Quoted keys are returned decoded so forbidden-key and duplicate-key checks see the
 * real key.
 */
function parseYamlKeyLine(line, invalidKeyEscapeError = defaultInvalidKeyEscapeError) {
  const indent = line.match(/^\s*/)[0].length;
  const content = line.slice(indent);
  if (!content) return null;

  if (content[0] === '"' || content[0] === "'") {
    const quote = content[0];
    let end = -1;
    for (let index = 1; index < content.length; index += 1) {
      const char = content[index];
      if (quote === "'") {
        if (char === "'") {
          if (content[index + 1] === "'") index += 1;
          else {
            end = index;
            break;
          }
        }
      } else if (char === "\\" && index + 1 < content.length) {
        index += 1;
      } else if (char === '"') {
        end = index;
        break;
      }
    }
    if (end === -1) return null;
    const rest = content.slice(end + 1).match(/^[ \t]*:((?:[ \t].*)?)$/);
    if (!rest) return null;
    const rawKey = content.slice(0, end + 1);
    const inner = rawKey.slice(1, -1);
    const key = quote === "'"
      ? inner.replace(/''/g, "'")
      : decodeDoubleQuotedYamlKey(inner, rawKey, invalidKeyEscapeError);
    return { indent, key, rawValue: rest[1] || "" };
  }

  if (YAML_PLAIN_KEY_FORBIDDEN_START.has(content[0])) return null;
  if (/^[-?:](?:[ \t]|$)/.test(content)) return null;
  // Simple keys (the pre-strict `[A-Za-z0-9_-]` charset) end at their first colon,
  // with or without whitespace around it, as the pre-strict parsers read them. This
  // keeps compact fields such as `status:active`, `generated :2026-01-01`, or
  // `component:"api: v2"` instead of silently dropping them. When the rest of the
  // line still holds a YAML `: ` separator outside quotes (`a:b: c`), YAML's rule
  // below decides the key instead.
  const simple = content.match(/^([A-Za-z0-9_-]+)[ \t]*:(.*)$/);
  if (simple && !hasUnquotedYamlSeparator(simple[2])) {
    return { indent, key: simple[1], rawValue: simple[2] };
  }
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (char === "#" && index > 0 && /[ \t]/.test(content[index - 1])) return null;
    if (char !== ":") continue;
    const next = content[index + 1];
    if (next !== undefined && next !== " " && next !== "\t") continue;
    const key = content.slice(0, index).trimEnd();
    if (!key) return null;
    return { indent, key, rawValue: content.slice(index + 1) };
  }
  return null;
}

// A value made only of node properties (`!!map`, `&anchor`) still opens a nested mapping.
function isMappingHeaderValue(rawValue) {
  const value = stripYamlSeparationComment(rawValue).trim();
  return !value || /^[&!]\S*(?:\s+[&!]\S*)*$/.test(value);
}

function parseSimpleYaml(raw, {
  forbiddenKeyError = (key) => `Forbidden YAML key "${key}" in frontmatter.`,
  duplicateKeyError = (key) => `Duplicate YAML key "${key}" in frontmatter.`,
  invalidKeyEscapeError = defaultInvalidKeyEscapeError,
  unterminatedQuoteError = (key) => `Unterminated quoted YAML value for key "${key}" in frontmatter.`,
  quoteTrailingContentError = (key) =>
    `Unexpected text after the closing quote of the multi-line YAML value for key "${key}" in frontmatter.`,
} = {}) {
  const source = stripBom(raw);
  const root = Object.create(null);
  const stack = [{ indent: -1, value: root }];
  // `opaque`: lines indented deeper than `indent` belong to a scalar body (block
  // scalar, multi-line plain scalar) or to a construct this parser does not model
  // (sequence item, flow collection), so they are never read as mapping keys.
  // `quoted`: only deeper lines may continue or close a multi-line quoted scalar.
  let physicalScalar = null;

  for (const line of source.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (physicalScalar && physicalScalar.kind === "opaque") {
      const indent = line.match(/^\s*/)[0].length;
      if (indent > physicalScalar.indent) continue;
      physicalScalar = null;
    } else if (physicalScalar && physicalScalar.kind === "quoted") {
      // Check indentation first so a sibling or parent key cannot supply the closing quote.
      if (line.match(/^\s*/)[0].length <= physicalScalar.indent) {
        throw new Error(unterminatedQuoteError(physicalScalar.key));
      }
      const closeIndex = quotedScalarCloseIndex(line, physicalScalar.quote);
      if (closeIndex === -1) continue;
      // Only whitespace or a comment may follow the closing quote; anything else
      // means the quote was not the scalar's end (e.g. it opened a later value).
      if (!/^(?:[ \t]+#.*)?[ \t]*$/.test(line.slice(closeIndex + 1))) {
        throw new Error(quoteTrailingContentError(physicalScalar.key));
      }
      physicalScalar = null;
      continue;
    }
    if (line.trimStart().startsWith("#")) continue;

    const parsedLine = parseYamlKeyLine(line, invalidKeyEscapeError);
    if (!parsedLine) {
      physicalScalar = { kind: "opaque", indent: line.match(/^\s*/)[0].length };
      continue;
    }

    const { indent, key, rawValue } = parsedLine;

    if (DANGEROUS_YAML_KEYS.has(key)) {
      throw new Error(forbiddenKeyError(key));
    }

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }

    const parent = stack[stack.length - 1].value;
    if (hasOwn(parent, key)) {
      throw new Error(duplicateKeyError(key));
    }
    if (isMappingHeaderValue(rawValue)) {
      const child = Object.create(null);
      parent[key] = child;
      stack.push({ indent, value: child });
      continue;
    }

    parent[key] = parseYamlScalar(rawValue);
    const scalar = stripYamlSeparationComment(rawValue).trim();
    const quote = scalar[0];
    // A value wrapped in quotes on one line is read as a whole value by
    // parseYamlScalar, even `"x\"` (older sprint-init wrote a trailing backslash
    // verbatim), so it never opens a multi-line scalar.
    const wrappedOnOneLine = scalar.length >= 2 && scalar.endsWith(quote);
    if (!isBlockScalarValue(rawValue) && (quote === "'" || quote === '"') &&
        !wrappedOnOneLine && quotedScalarCloseIndex(scalar, quote, 1) === -1) {
      physicalScalar = { kind: "quoted", quote, key, indent };
    } else {
      physicalScalar = { kind: "opaque", indent };
    }
  }

  // A blank line cannot close an open quote at the end of the frontmatter.
  if (physicalScalar && physicalScalar.kind === "quoted") {
    throw new Error(unterminatedQuoteError(physicalScalar.key));
  }

  return root;
}

/**
 * Resolve a sprint's scope key from its frontmatter (multi-track partitioning).
 * Priority: non-empty `component:` wins; else `scope:` path globs; else none.
 * A track declares one axis, never both (PRD D1).
 */
function sprintScopeKey(frontmatter) {
  const fm = frontmatter || {};
  const rawComponent = hasOwn(fm, "component") ? fm.component : undefined;
  const rawScope = hasOwn(fm, "scope") ? fm.scope : undefined;
  const component = typeof rawComponent === "string" ? rawComponent.trim() : "";
  // Both axes, or a non-string component, break the one-axis rule: the
  // readable axis still decides overlap, but the track is never provably
  // disjoint (`unknown`).
  const malformedComponent = rawComponent !== undefined && rawComponent !== null
    && typeof rawComponent !== "string";
  const hasScope = Array.isArray(rawScope) ? rawScope.length > 0 : rawScope !== undefined;
  if (component) {
    return hasScope
      ? { kind: "component", value: component, unknown: true }
      : { kind: "component", value: component };
  }
  const scope = Array.isArray(rawScope)
    ? rawScope.map((glob) => typeof glob === "string" ? glob.trim() : null)
    : [];
  if (scope.length) {
    const globs = scope.filter((glob) => normalizeScopePrefix(glob) !== null);
    if (globs.length === 0) return { kind: "unknown" };
    return { kind: "scope", globs, unknown: globs.length !== scope.length || malformedComponent };
  }
  return malformedComponent ? { kind: "unknown" } : { kind: "none" };
}

// Only directory prefixes are supported; other glob syntax has unknown overlap.
// Returns the normalized comparison key (NFC + lowercase).
function normalizeScopePrefix(glob) {
  if (typeof glob !== "string") return null;
  const prefix = glob.replace(/\/(?:\*{1,2})?$/, "");
  if (!prefix || prefix.startsWith("/") || /[?*\[\]{}!\\"',\r\n]/.test(prefix)) return null;
  if (prefix.split("/").some((segment) => !segment || segment === "." || segment === "..")) return null;
  return normalizeComparisonText(prefix);
}

function globsOverlap(a, b) {
  const na = normalizeScopePrefix(a);
  const nb = normalizeScopePrefix(b);
  if (na === null || nb === null) return false;
  if (na === nb) return true;
  return na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`); // nested paths overlap
}

/**
 * Do two sprints' scopes overlap? The single shared predicate consumed by
 * sprint-state (OVERLAPPING_TRACKS), sprint-init (refuse), and backlog-doctor.
 * component: normalized equality; supported scope: normalized directory-prefix containment.
 * Cross-axis, scopeless, and unsupported scope pairs return false (unknown).
 */
function scopesOverlap(frontmatterA, frontmatterB) {
  const a = sprintScopeKey(frontmatterA);
  const b = sprintScopeKey(frontmatterB);
  if (a.kind === "component" && b.kind === "component") {
    return normalizeComparisonText(a.value) === normalizeComparisonText(b.value);
  }
  if (a.kind === "scope" && b.kind === "scope") {
    return a.globs.some((ga) => b.globs.some((gb) => globsOverlap(ga, gb)));
  }
  return false;
}

module.exports = {
  withFileLock,
  stripBom,
  slugify,
  parseSimpleYaml,
  sprintScopeKey,
  scopesOverlap,
  normalizeScopePrefix,
  ISSUE_REF_RE,
  parseIssueRef,
  parsePlanCheckbox,
  DEFAULT_BACKLOG_DIR,
  GH_EXEC_DEFAULTS,
};
