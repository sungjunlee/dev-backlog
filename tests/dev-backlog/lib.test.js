const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const SKILL_SCRIPTS = path.resolve(__dirname, "../../skills/dev-backlog/scripts");
const {
  stripBom,
  slugify,
  scopesOverlap,
  sprintScopeKey,
  normalizeScopePrefix,
  parseSimpleYaml,
  parseIssueRef,
  parsePlanCheckbox,
} = require(path.join(SKILL_SCRIPTS, "lib.js"));

describe("stripBom", () => {
  it("removes only one leading UTF-8 BOM and stringifies safely", () => {
    assert.equal(stripBom("\uFEFFhello"), "hello");
    assert.equal(stripBom("\uFEFF\uFEFFhello"), "\uFEFFhello");
    assert.equal(stripBom("hello"), "hello");
    assert.equal(stripBom(null), "");
    assert.equal(stripBom(undefined), "");
  });
});

// --- slugify ---

describe("slugify", () => {
  it("converts spaces to hyphens and lowercases", () => {
    assert.equal(slugify("Auth System"), "auth-system");
  });

  it("removes special characters", () => {
    assert.equal(slugify("OAuth2 (flow)"), "oauth2-flow");
    assert.equal(slugify("hello@world!"), "hello-world");
  });

  it("collapses multiple hyphens", () => {
    assert.equal(slugify("a---b"), "a-b");
  });

  it("trims leading and trailing hyphens", () => {
    assert.equal(slugify("-hello-"), "hello");
  });

  it("lowercases output", () => {
    assert.equal(slugify("Hello World"), "hello-world");
  });

  it("uses a deterministic sha1 fallback for non-Latin-only topics instead of collapsing them", () => {
    // Contract: non-empty NFC text with no ASCII slug chars -> sprint-<sha1(NFC)[0..8]>.
    const korean = slugify("인증 시스템");
    assert.equal(korean, "sprint-59d950c5");
    assert.match(korean, /^sprint-[0-9a-f]{8}$/);
    assert.equal(slugify("인증 시스템".normalize("NFD")), korean);
    assert.notEqual(slugify("결제 시스템"), korean);
    assert.equal(slugify("결제 시스템"), "sprint-02d8de12");
  });

  it("keeps mixed ASCII and non-ASCII topics distinct with an ASCII-safe hash suffix", () => {
    const oauth = slugify("OAuth2 인증");
    assert.match(oauth, /^oauth2-[0-9a-f]{8}$/);
    assert.equal(slugify("OAuth2 인증".normalize("NFD")), oauth);

    const auth = slugify("v2 인증 시스템");
    const billing = slugify("v2 결제 시스템");
    assert.match(auth, /^v2-[0-9a-f]{8}$/);
    assert.match(billing, /^v2-[0-9a-f]{8}$/);
    assert.notEqual(auth, billing);
    assert.notEqual(slugify("API 인증 개선"), slugify("API 결제 개선"));
    assert.notEqual(slugify("1분기 인증"), slugify("1분기 결제"));
  });

  it("keeps pure-ASCII topics byte-identical to their historical slugs", () => {
    assert.equal(slugify("API auth v2"), "api-auth-v2");
    assert.equal(slugify("hello@world!"), "hello-world");
    assert.equal(slugify("OAuth2 (flow)"), "oauth2-flow");
  });

  it("returns empty for empty or whitespace-only input", () => {
    assert.equal(slugify(""), "");
    assert.equal(slugify("   "), "");
  });
});

// --- #N plan-ref grammar (GitHub-only since #445) ---

describe("parseIssueRef", () => {
  it("parses a complete GitHub issue ref", () => {
    assert.deepEqual(parseIssueRef("#1"), {
      id: "1", ref: "#1", issue_number: 1,
    });
    assert.deepEqual(parseIssueRef("#42"), {
      id: "42", ref: "#42", issue_number: 42,
    });
  });

  it("rejects everything that is not a complete #N ref", () => {
    for (const value of [
      "#0", "#01", "#42.10", "#", "#abc", "#42abc", " #42", "#42 ",
      "BACK-1", "BACK-1.2", "1", "", null, undefined, 42,
    ]) {
      assert.equal(parseIssueRef(value), null, JSON.stringify(value));
    }
  });
});

describe("parsePlanCheckbox", () => {
  it("parses each marker with its ref and title", () => {
    assert.deepEqual(parsePlanCheckbox("- [~] #12 Child [branch:child]"), {
      checkboxState: "~",
      identity: { id: "12", ref: "#12", issue_number: 12 },
      title: "Child [branch:child]",
    });
    assert.equal(parsePlanCheckbox("- [x] #7").title, "");
    assert.equal(parsePlanCheckbox("- [ ] #7").checkboxState, " ");
  });

  it("returns null for non-checkbox lines and refs outside the grammar", () => {
    for (const line of [
      "- [ ] BACK-1.2 Partial",
      "- [ ] #0 Invalid",
      "- [?] #1 Bad marker",
      "### Batch 1",
      "",
    ]) {
      assert.equal(parsePlanCheckbox(line), null, line);
    }
  });
});

// --- parseSimpleYaml ---

function plainMaps(value) {
  if (Array.isArray(value)) return value.map(plainMaps);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) out[key] = plainMaps(value[key]);
    return out;
  }
  return value;
}

describe("parseSimpleYaml", () => {
  it("uses null-prototype maps for root and nested mappings", () => {
    const parsed = parseSimpleYaml([
      "status: active",
      "nested:",
      "  child: ok",
      "",
    ].join("\n"));
    assert.equal(Object.getPrototypeOf(parsed), null);
    assert.equal(Object.getPrototypeOf(parsed.nested), null);
    assert.deepEqual(plainMaps(parsed), {
      status: "active",
      nested: { child: "ok" },
    });
  });

  it("strips only quote-aware YAML separation comments", () => {
    assert.deepEqual(
      plainMaps(parseSimpleYaml([
        "status: active # keep",
        "plain: value#suffix",
        "single: 'it''s # inside' # outside",
        'double: "say \\"#\\" here" # outside',
        "count: 75 # outside",
        'items: ["one # inside", two] # outside',
        "",
      ].join("\n"))),
      {
        status: "active",
        plain: "value#suffix",
        single: "it's # inside",
        double: 'say \\"#\\" here',
        count: 75,
        items: ["one # inside", "two"],
      }
    );
  });

  it("does not parse block scalar physical content as keys", () => {
    const parsed = parseSimpleYaml([
      "status: active",
      "literal: |",
      "  status: hidden",
      "  component: HIDDEN",
      "folded: &copy !text >-2 # keep",
      "  status: hidden",
      "  component: ALSO-HIDDEN",
      "component: REAL",
      "",
    ].join("\n"));
    assert.equal(parsed.status, "active");
    assert.equal(parsed.component, "REAL");
  });

  it("does not parse multiline quoted scalar content as keys", () => {
    const parsed = parseSimpleYaml([
      "status: active",
      "single: 'first line",
      "  status: hidden",
      "  it''s still quoted",
      "  last line'",
      'double: "first \\"still quoted',
      "  status: hidden",
      '  last line"',
      "component: REAL",
      "",
    ].join("\n"));
    assert.equal(parsed.status, "active");
    assert.equal(parsed.component, "REAL");
  });

  it("parses inline arrays and strips surrounding quotes", () => {
    const parsed = parseSimpleYaml(
      'scope: ["src/auth/**", "src/authz/**"]\ncomponent: \'MY-COMPONENT\'\n'
    );
    assert.deepEqual(parsed.scope, ["src/auth/**", "src/authz/**"]);
    assert.equal(parsed.component, "MY-COMPONENT");
  });

  it("keeps consecutive apostrophes inside double quotes while unescaping single quotes", () => {
    const parsed = parseSimpleYaml([
      "double: \"it''s\"",
      "single: 'it''s'",
      "",
    ].join("\n"));
    assert.equal(parsed.double, "it''s");
    assert.equal(parsed.single, "it's");
  });

  it("strips one leading UTF-8 BOM before parsing", () => {
    assert.deepEqual(
      plainMaps(parseSimpleYaml("\uFEFFstatus: active\ncomponent: auth\n")),
      { status: "active", component: "auth" }
    );
  });

  it("rejects forbidden prototype-polluting keys at root and nested levels", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.throws(
        () => parseSimpleYaml(`safe: kept\n${key}: value\n`),
        (error) => /Forbidden YAML key/.test(error.message) && error.message.includes(key),
        key
      );
      assert.throws(
        () => parseSimpleYaml(`nested:\n  ${key}: value\n`),
        (error) => /Forbidden YAML key/.test(error.message) && error.message.includes(key),
        `nested.${key}`
      );
      assert.throws(
        () => parseSimpleYaml(`${key}:\n  polluted: yes\n`),
        (error) => /Forbidden YAML key/.test(error.message) && error.message.includes(key)
      );
    }
    assert.equal(Object.prototype.polluted, undefined);
  });

  it("rejects dangerous keys with block scalars, multiline values, or comments without polluting", () => {
    for (const source of [
      "constructor: |\n  status: closed\n",
      "__proto__: >-\n  status: closed\n",
      "prototype: 'first line\n  status: closed\n  last line'\n",
      "nested:\n  constructor: \"first line\n    status: closed\n    last line\"\n",
      "constructor: # ignore nested mapping\n  status: closed\n",
    ]) {
      assert.throws(
        () => parseSimpleYaml(source),
        (error) => /Forbidden YAML key/.test(error.message),
        source
      );
    }
    assert.equal(Object.prototype.polluted, undefined);
  });

  it("does not treat dangerous-looking scalar content as mapping keys", () => {
    const parsed = parseSimpleYaml([
      "status: active",
      "literal: |",
      "  __proto__: not a key",
      "  constructor: not a key",
      "quoted: 'first line",
      "  prototype: not a key",
      "  last line'",
      "component: REAL",
      "",
    ].join("\n"));
    assert.equal(parsed.status, "active");
    assert.equal(parsed.component, "REAL");
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Object.hasOwn(parsed, key), false, key);
    }
  });

  it("treats commented mapping headers as nested mappings", () => {
    const parsed = parseSimpleYaml([
      "status: active",
      "metadata: # historical information",
      "  status: completed",
      "",
    ].join("\n"));
    assert.deepEqual(plainMaps(parsed), {
      status: "active",
      metadata: { status: "completed" },
    });
  });

  it("normalizes quoted keys and whitespace before colons for strict checks", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.throws(
        () => parseSimpleYaml(`"${key}": value\n`),
        (error) => /Forbidden YAML key/.test(error.message) && error.message.includes(key),
        key
      );
      assert.throws(
        () => parseSimpleYaml(`nested:\n  '${key}' : value\n`),
        (error) => /Forbidden YAML key/.test(error.message) && error.message.includes(key),
        `nested.${key}`
      );
      assert.throws(
        () => parseSimpleYaml(`"${key}":\n  polluted: yes\n`),
        (error) => /Forbidden YAML key/.test(error.message) && error.message.includes(key),
        `"${key}" mapping`
      );
    }
    assert.throws(
      () => parseSimpleYaml('status: active\n"status": completed\n'),
      (error) => /Duplicate YAML key/.test(error.message) && error.message.includes("status")
    );
    assert.throws(
      () => parseSimpleYaml("status: active\nstatus : completed\n"),
      (error) => /Duplicate YAML key/.test(error.message) && error.message.includes("status")
    );
    assert.deepEqual(
      plainMaps(parseSimpleYaml([
        '"status": active',
        "'component' : auth",
        '"metadata": # comment',
        '  "status": completed',
        "",
      ].join("\n"))),
      {
        status: "active",
        component: "auth",
        metadata: { status: "completed" },
      }
    );
  });

  it("rejects duplicate keys within the same mapping level", () => {
    assert.throws(
      () => parseSimpleYaml("status: active\nstatus: completed\n"),
      (error) => /Duplicate YAML key/.test(error.message) && error.message.includes("status")
    );
    assert.throws(
      () => parseSimpleYaml("nested:\n  child: one\n  other: two\n  child: three\n"),
      (error) => /Duplicate YAML key/.test(error.message) && error.message.includes("child")
    );
    assert.throws(
      () => parseSimpleYaml("nested:\n  child: one\nother:\n  child: two\nnested:\n  child: three\n"),
      (error) => /Duplicate YAML key/.test(error.message) && error.message.includes("nested")
    );
    assert.throws(
      () => parseSimpleYaml("nested: one\nnested: two\n"),
      (error) => /Duplicate YAML key/.test(error.message) && error.message.includes("nested")
    );
    assert.deepEqual(
      plainMaps(parseSimpleYaml("first:\n  status: active\nsecond:\n  status: completed\n")),
      {
        first: { status: "active" },
        second: { status: "completed" },
      }
    );
  });

  it("parses quoted commas in inline arrays without splitting elements", () => {
    const parsed = parseSimpleYaml(
      'scope: [a, "b,c", \'d, e\']\nempty: []\n'
    );
    assert.deepEqual(parsed.scope, ["a", "b,c", "d, e"]);
    assert.deepEqual(parsed.empty, []);
  });

  it("parses quoted commas, escaped quotes, and trailing commas in inline arrays", () => {
    const parsed = parseSimpleYaml([
      'scope: ["src/a,b/**", \'src/c,d/**\', "escaped \\"quote, still\\"", plain,]',
      "single: ['it''s, fine', next]",
      "",
    ].join("\n"));
    assert.deepEqual(parsed.scope, [
      "src/a,b/**",
      "src/c,d/**",
      'escaped \\"quote, still\\"',
      "plain",
    ]);
    assert.deepEqual(parsed.single, ["it's, fine", "next"]);
  });

  it("handles malformed and empty input gracefully", () => {
    assert.deepEqual(plainMaps(parseSimpleYaml("not valid yaml: [\n")), {});
    assert.deepEqual(plainMaps(parseSimpleYaml("")), {});
  });

  it("handles CRLF input, full-line comments, and tab-separated comments", () => {
    const parsed = parseSimpleYaml([
      "# full-line comment: ignored",
      "  ",
      "status: active\t# tab separation",
      'scope: ["src/auth/**", "src/authz/**"]',
      "count: 0",
      "",
    ].join("\r\n"));
    assert.deepEqual(plainMaps(parsed), {
      status: "active",
      scope: ["src/auth/**", "src/authz/**"],
      count: 0,
    });
  });

  it("parses nested mappings, scalar literals, and empty inline arrays", () => {
    const parsed = parseSimpleYaml([
      "enabled: true",
      "disabled: false",
      "count: -3",
      "ratio: 0.5",
      "items: []",
      "nested:",
      "  status: active",
      "  scope: [src, tests]",
      "component: REAL",
      "",
    ].join("\n"));
    assert.deepEqual(plainMaps(parsed), {
      enabled: true,
      disabled: false,
      count: -3,
      ratio: 0.5,
      items: [],
      nested: { status: "active", scope: ["src", "tests"] },
      component: "REAL",
    });
  });
});

describe("scopesOverlap", () => {
  it("component: overlaps on normalized equality", () => {
    assert.equal(scopesOverlap({ component: "auth" }, { component: "auth" }), true);
    assert.equal(scopesOverlap({ component: "auth" }, { component: "billing" }), false);
  });

  it("scope: globs overlap on normalized path-prefix containment", () => {
    assert.equal(scopesOverlap({ scope: ["src/auth/**"] }, { scope: ["src/billing/**"] }), false);
    assert.equal(scopesOverlap({ scope: ["src/auth/**"] }, { scope: ["src/auth/**"] }), true);
    assert.equal(scopesOverlap({ scope: ["src/auth/**"] }, { scope: ["src/auth/session/**"] }), true);
  });

  it("cross-axis or scopeless pairs cannot prove overlap (false)", () => {
    assert.equal(scopesOverlap({ component: "auth" }, { scope: ["src/auth/**"] }), false);
    assert.equal(scopesOverlap({}, {}), false);
    assert.equal(scopesOverlap({ component: "auth" }, {}), false);
  });

  it("detects case aliases and NFC/NFD canonical equivalents without changing display values", () => {
    assert.equal(
      scopesOverlap({ scope: ["src/Auth/**"] }, { scope: ["src/auth/**"] }),
      true
    );
    assert.equal(
      scopesOverlap({ scope: ["src/Auth/API/**"] }, { scope: ["src/auth/**"] }),
      true
    );
    assert.equal(scopesOverlap({ component: "Auth" }, { component: "auth" }), true);
    assert.equal(
      scopesOverlap(
        { component: "인증" },
        { component: "인증".normalize("NFD") }
      ),
      true
    );
    const nfdScope = "src/인증/**".normalize("NFD");
    assert.equal(
      scopesOverlap({ scope: ["src/인증/**"] }, { scope: [nfdScope] }),
      true
    );
    // Display values stay as authored; only comparison keys are normalized.
    assert.deepEqual(
      sprintScopeKey({ component: " Auth " }),
      { kind: "component", value: "Auth" }
    );
    assert.deepEqual(
      sprintScopeKey({ scope: ["src/Auth/**"] }),
      { kind: "scope", globs: ["src/Auth/**"], unknown: false }
    );
  });

  it("classifies scope keys and normalizes supported prefixes while rejecting unsafe forms", () => {
    assert.equal(normalizeScopePrefix("src/auth"), "src/auth");
    assert.equal(normalizeScopePrefix("src/auth/"), "src/auth");
    assert.equal(normalizeScopePrefix("src/auth/*"), "src/auth");
    assert.equal(normalizeScopePrefix("src/auth/**"), "src/auth");
    assert.equal(normalizeScopePrefix("src/Auth/**"), "src/auth");
    assert.equal(normalizeScopePrefix("src/인증/**".normalize("NFD")), "src/인증");
    for (const bad of [
      "", "/", "/src/auth", "src/../auth", "src/./auth", "src//auth",
      "src/**/*.ts", "src/auth*", "src\\auth", "src, auth", "src\n",
      "src/auth/**/x", null,
    ]) {
      assert.equal(normalizeScopePrefix(bad), null, JSON.stringify(bad));
    }

    assert.deepEqual(sprintScopeKey({ component: " auth " }), { kind: "component", value: "auth" });
    assert.deepEqual(
      sprintScopeKey({ component: "auth", scope: ["src/auth/**"] }),
      { kind: "component", value: "auth", unknown: true },
    );
    assert.deepEqual(
      sprintScopeKey({ scope: ["src/auth/**"] }),
      { kind: "scope", globs: ["src/auth/**"], unknown: false },
    );
    assert.deepEqual(
      sprintScopeKey({ scope: ["src/**/*.ts", "src/auth/**"] }),
      { kind: "scope", globs: ["src/auth/**"], unknown: true },
    );
    assert.deepEqual(sprintScopeKey({ scope: ["src/**/*.ts"] }), { kind: "unknown" });
    assert.deepEqual(sprintScopeKey({ scope: [] }), { kind: "none" });
    assert.deepEqual(sprintScopeKey({ component: 42 }), { kind: "unknown" });
    assert.equal(scopesOverlap({ component: " auth " }, { component: "auth" }), true);
    assert.equal(scopesOverlap({ scope: ["src/auth/"] }, { scope: ["src/auth/**"] }), true);
  });

  it("reads only own frontmatter properties and ignores inherited scope axes", () => {
    const inherited = Object.create({
      component: "auth",
      scope: ["src/auth/**"],
    });
    assert.deepEqual(sprintScopeKey(inherited), { kind: "none" });
    assert.equal(scopesOverlap(inherited, { component: "auth" }), false);

    const own = Object.assign(Object.create(null), {
      component: "auth",
      scope: ["src/auth/**"],
    });
    assert.deepEqual(sprintScopeKey(own), {
      kind: "component",
      value: "auth",
      unknown: true,
    });
  });
});
