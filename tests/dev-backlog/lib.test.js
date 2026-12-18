const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const SKILL_SCRIPTS = path.resolve(__dirname, "../../skills/dev-backlog/scripts");
const {
  slugify,
  scopesOverlap,
  sprintScopeKey,
  normalizeScopePrefix,
  parseSimpleYaml,
  parseIssueRef,
  parsePlanCheckbox,
} = require(path.join(SKILL_SCRIPTS, "lib.js"));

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

  it("returns empty for non-ASCII-only input", () => {
    assert.equal(slugify("인증 시스템"), "");
  });

  it("handles mixed ASCII and non-ASCII", () => {
    assert.equal(slugify("OAuth2 인증"), "oauth2");
  });

  it("returns empty for empty input", () => {
    assert.equal(slugify(""), "");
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

describe("parseSimpleYaml", () => {
  it("strips only quote-aware YAML separation comments", () => {
    assert.deepEqual(
      parseSimpleYaml([
        "status: active # keep",
        "plain: value#suffix",
        "single: 'it''s # inside' # outside",
        'double: "say \\"#\\" here" # outside',
        "count: 75 # outside",
        'items: ["one # inside", two] # outside',
        "",
      ].join("\n")),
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
      parseSimpleYaml("\uFEFFstatus: active\ncomponent: auth\n"),
      { status: "active", component: "auth" }
    );
  });

  it("ignores prototype-polluting keys at root and nested levels", () => {
    const parsed = parseSimpleYaml([
      "safe: kept",
      "__proto__:",
      "  polluted: yes",
      "constructor:",
      "  prototype:",
      "    polluted: yes",
      "prototype:",
      "  also_polluted: yes",
      "nested:",
      "  constructor:",
      "    polluted: yes",
      "  child: ok",
      "",
    ].join("\n"));
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(Object.prototype.also_polluted, undefined);
    assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
    assert.deepEqual(parsed, { safe: "kept", nested: { child: "ok" } });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Object.hasOwn(parsed, key), false, key);
    }
  });

  it("tracks block and quoted scalar bodies under dangerous keys without leaking them", () => {
    const parsed = parseSimpleYaml([
      "status: active",
      "constructor: |",
      "  status: closed",
      "  component: HIDDEN",
      "__proto__: >-",
      "  status: closed",
      "prototype: 'first line",
      "  status: closed",
      "  last line'",
      "nested:",
      '  constructor: "first line',
      "    status: closed",
      '    last line"',
      "  child: ok",
      "component: REAL",
      "",
    ].join("\n"));
    assert.deepEqual(parsed, {
      status: "active",
      nested: { child: "ok" },
      component: "REAL",
    });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Object.hasOwn(parsed, key), false, key);
    }
  });

  it("treats commented mapping headers under dangerous keys as discarded mappings", () => {
    const parsed = parseSimpleYaml([
      "status: active",
      "constructor: # ignore nested mapping",
      "  status: closed",
      "  prototype:",
      "    polluted: yes",
      "__proto__: # ignore nested mapping",
      "  component: HIDDEN",
      "component: REAL",
      "",
    ].join("\n"));
    assert.equal(Object.prototype.polluted, undefined);
    assert.deepEqual(parsed, { status: "active", component: "REAL" });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Object.hasOwn(parsed, key), false, key);
    }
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
    assert.deepEqual(parseSimpleYaml("not valid yaml: [\n"), {});
    assert.deepEqual(parseSimpleYaml(""), {});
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
    assert.deepEqual(parsed, {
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
    assert.deepEqual(parsed, {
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
  it("component: overlaps only on exact equality", () => {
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

  it("classifies scope keys and normalizes supported prefixes while rejecting unsafe forms", () => {
    assert.equal(normalizeScopePrefix("src/auth"), "src/auth");
    assert.equal(normalizeScopePrefix("src/auth/"), "src/auth");
    assert.equal(normalizeScopePrefix("src/auth/*"), "src/auth");
    assert.equal(normalizeScopePrefix("src/auth/**"), "src/auth");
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
});
