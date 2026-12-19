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

  it("rejects a quoted scalar left open until the end of the frontmatter", () => {
    for (const [source, key] of [
      ['note:"unfinished: text\ngenerated: 2026-01-01\n', "note"],
      ["note: 'unfinished: text\ngenerated: bad\n", "note"],
      ['status: active\nnested:\n  title: "open\n  status: hidden\n', "title"],
      ['note: "dangling', "note"],
    ]) {
      assert.throws(
        () => parseSimpleYaml(source),
        (error) => /Unterminated quoted YAML value/.test(error.message) && error.message.includes(`"${key}"`),
        source
      );
    }
    // Closed multi-line quotes, quoted colons, compact and spaced keys, and block
    // scalars still parse.
    assert.deepEqual(
      plainMaps(parseSimpleYaml([
        'note:"closed: text"',
        "generated :2026-01-01",
        "multi: 'first",
        "  last'",
        "body: |",
        '  "not a quote opener',
        "",
      ].join("\n"))),
      // Multi-line bodies keep only their first physical line (existing behavior).
      { note: "closed: text", generated: "2026-01-01", multi: "'first", body: "|" }
    );
  });

  it("rejects text after the closing quote of a multi-line quoted scalar", () => {
    for (const source of [
      'note: "unfinished: text\ngenerated: 2026-01-01\nscope: "open"\n',
      "note: 'unfinished: text\ngenerated: bad\nscope: 'open'\n",
      'note: "first\n  last" trailing\n',
    ]) {
      assert.throws(
        () => parseSimpleYaml(source),
        (error) => /Unexpected text after the closing quote/.test(error.message) && error.message.includes('"note"'),
        source
      );
    }
    // Whitespace or a comment after the closing quote is still fine.
    assert.deepEqual(
      plainMaps(parseSimpleYaml('note: "first\n  last"  # done\nstatus: active\n')),
      { note: '"first', status: "active" }
    );
  });

  it("reads a one-line quoted value ending in a backslash as a whole value", () => {
    // Older sprint-init wrote `--component 'foo\\'` verbatim inside double quotes.
    assert.deepEqual(
      plainMaps(parseSimpleYaml('status: active\ncomponent: "foo\\"\nnext: kept\n')),
      { status: "active", component: "foo\\", next: "kept" }
    );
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

  it("keeps reading compact key:value fields that the pre-strict parser accepted", () => {
    const parsed = parseSimpleYaml([
      "generated:2026-01-01",
      "status:active # note",
      "started:2026-01-01T10:00:00Z",
      "url:http://example.com:8080/x",
      "parent:",
      "  child:value",
      "sibling: spaced",
      "",
    ].join("\n"));
    assert.deepEqual(plainMaps(parsed), {
      generated: "2026-01-01",
      status: "active",
      started: "2026-01-01T10:00:00Z",
      url: "http://example.com:8080/x",
      parent: { child: "value" },
      sibling: "spaced",
    });
    // A YAML `: ` separator later on the line still decides the key, as in YAML.
    assert.deepEqual(plainMaps(parseSimpleYaml("a:b: c\n")), { "a:b": "c" });
    // A colon inside a quoted compact value is not a separator.
    assert.deepEqual(plainMaps(parseSimpleYaml("generated :2026-01-01\n")), {
      generated: "2026-01-01",
    });
    assert.deepEqual(
      plainMaps(parseSimpleYaml('component:"api: v2"\nscope:["src: auth/**", lib/**]\n')),
      { component: "api: v2", scope: ["src: auth/**", "lib/**"] }
    );
    // Keys outside the simple charset keep YAML's colon-plus-whitespace rule.
    assert.deepEqual(plainMaps(parseSimpleYaml("a.b:c: d\n")), { "a.b:c": "d" });
    // Compact keys go through the same forbidden and duplicate checks.
    assert.throws(() => parseSimpleYaml("__proto__:x\n"), /Forbidden YAML key "__proto__"/);
    assert.throws(
      () => parseSimpleYaml("status:active\nstatus: completed\n"),
      /Duplicate YAML key "status"/
    );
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

  it("decodes escapes in quoted keys before forbidden and duplicate checks", () => {
    assert.throws(
      () => parseSimpleYaml('status: active\n"st\\u0061tus": completed\n'),
      (error) => /Duplicate YAML key "status"/.test(error.message)
    );
    assert.throws(
      () => parseSimpleYaml('"st\\x61tus": completed\nstatus: active\n'),
      (error) => /Duplicate YAML key "status"/.test(error.message)
    );
    assert.throws(
      () => parseSimpleYaml('nested:\n  "ch\\U00000069ld": one\n  child: two\n'),
      (error) => /Duplicate YAML key "child"/.test(error.message)
    );
    for (const source of [
      '"\\u005f_proto__": x\n',
      '"\\x5f\\x5fproto__": x\n',
      '"__proto\\u005F\\U0000005f":\n  polluted: yes\n',
      'nested:\n  "c\\u006fnstructor" : x\n',
      '"prot\\x6ftype": |\n  status: closed\n',
    ]) {
      assert.throws(
        () => parseSimpleYaml(source),
        (error) => /Forbidden YAML key/.test(error.message),
        source
      );
    }
    assert.equal(Object.prototype.polluted, undefined);

    // Single-quoted keys: '' is the only escape, backslashes are literal.
    assert.throws(
      () => parseSimpleYaml("\"it's\": a\n'it''s': b\n"),
      (error) => /Duplicate YAML key "it's"/.test(error.message)
    );
    assert.deepEqual(
      plainMaps(parseSimpleYaml([
        "status: active",
        "'st\\u0061tus': literal backslash key",
        '"tab\\tkey": 1',
        '"quote\\"key": 2',
        '"smile\\ud83d\\ude00": 3',
        '"": empty',
        "",
      ].join("\n"))),
      {
        status: "active",
        "st\\u0061tus": "literal backslash key",
        "tab\tkey": 1,
        'quote"key': 2,
        "smile\u{1F600}": 3,
        "": "empty",
      }
    );
  });

  it("rejects invalid escape sequences in double-quoted keys", () => {
    for (const [source, escape] of [
      ['"st\\qtus": x\n', "\\q"],
      ['"bad\\u00zz": x\n', "\\u00zz"],
      ['"short\\u61": x\n', "\\u61"],
      ['"hex\\xg1": x\n', "\\xg1"],
      ['"big\\UFFFFFFFF": x\n', "\\UFFFFFFFF"],
      ['nested:\n  "a\\\'b": x\n', "\\'"],
    ]) {
      assert.throws(
        () => parseSimpleYaml(source),
        (error) => /Invalid escape sequence/.test(error.message) && error.message.includes(escape),
        source
      );
    }
    // Escapes in values and inside scalar bodies are not key escapes.
    assert.deepEqual(
      plainMaps(parseSimpleYaml('title: "a\\qb"\nnotes: |\n  "st\\qtus": x\n')),
      { title: "a\\qb", notes: "|" }
    );
  });

  it("recognizes dotted and other plain mapping headers so their bodies stay out of the parent", () => {
    assert.deepEqual(
      plainMaps(parseSimpleYaml("generated: 2026-01-01\nreview.notes: |\n  generated: yesterday\n")),
      { generated: "2026-01-01", "review.notes": "|" }
    );
    assert.deepEqual(
      plainMaps(parseSimpleYaml("generated: 2026-01-01\nreview.meta:\n  generated: yesterday\n")),
      { generated: "2026-01-01", "review.meta": { generated: "yesterday" } }
    );
    assert.throws(
      () => parseSimpleYaml("review.notes: a\nreview.notes: b\n"),
      (error) => /Duplicate YAML key "review.notes"/.test(error.message)
    );
    assert.throws(
      () => parseSimpleYaml("review.meta:\n  a: 1\nother: x\n\"review.meta\": |\n  text\n"),
      (error) => /Duplicate YAML key "review.meta"/.test(error.message)
    );

    for (const indicator of ["|", ">", "|-", ">+", "|2", ">2-", "|+1"]) {
      for (const header of ["review.notes", "src/app notes", "한글.키", '"quoted.key"', "a:b"]) {
        const parsed = parseSimpleYaml([
          "generated: 2026-01-01",
          `${header}: ${indicator} # body follows`,
          "  generated: yesterday",
          "",
          "    __proto__: not a key",
          "status: active",
          "",
        ].join("\n"));
        assert.deepEqual(
          Object.keys(parsed),
          ["generated", header.replace(/"/g, ""), "status"],
          `${header}: ${indicator}`
        );
      }
    }

    // Nested headers of every key shape scope their children.
    assert.deepEqual(
      plainMaps(parseSimpleYaml([
        "status: active",
        "review meta:",
        "  status: one",
        "  deep.er: !!map",
        "    status: two",
        "'quoted meta' : &anchor",
        "  status: three",
        "status.next: done",
        "",
      ].join("\n"))),
      {
        status: "active",
        "review meta": { status: "one", "deep.er": { status: "two" } },
        "quoted meta": { status: "three" },
        "status.next": "done",
      }
    );
    assert.throws(
      () => parseSimpleYaml("review.meta:\n  generated: a\n  generated: b\n"),
      (error) => /Duplicate YAML key "generated"/.test(error.message)
    );
  });

  it("keeps scalar continuations and sequence items out of mapping-key checks", () => {
    assert.deepEqual(
      plainMaps(parseSimpleYaml([
        "status: active",
        "summary: first line",
        "  status: continuation text",
        "  status: more continuation text",
        "items:",
        "  - name: one",
        "    status: a",
        "  - name: two",
        "    status: b",
        "flush:",
        "- status: c",
        "  name: three",
        "- status: d",
        "component: auth",
        "",
      ].join("\n"))),
      { status: "active", summary: "first line", items: {}, flush: {}, component: "auth" }
    );
    assert.throws(
      () => parseSimpleYaml("items:\n  - status: a\nstatus: one\nstatus: two\n"),
      (error) => /Duplicate YAML key "status"/.test(error.message)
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
    // A plain key may contain spaces; the unterminated flow value stays an opaque string.
    assert.deepEqual(plainMaps(parseSimpleYaml("not valid yaml: [\n")), { "not valid yaml": "[" });
    assert.deepEqual(plainMaps(parseSimpleYaml("[not a mapping\n  status: x\n- item: 1\n? explicit\n")), {});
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
