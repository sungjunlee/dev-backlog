const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const SKILL_SCRIPTS = path.resolve(__dirname, "../../skills/backlog-triage/scripts");
const {
  parseAnchor,
  argSyntaxErrors,
} = require(path.join(SKILL_SCRIPTS, "anchor.js"));

describe("triage anchor grammar", () => {
  it("parses indented anchors, unescapes quoted args, and reports duplicate or malformed payloads", () => {
    const anchor = parseAnchor('  <!-- triage:revisit #42 reason="needs \\"owner\\" input" cluster=auth -->');
    assert.deepEqual(anchor, {
      verb: "revisit",
      issueNumber: 42,
      argsText: 'reason="needs \\"owner\\" input" cluster=auth',
      args: { reason: 'needs "owner" input', cluster: "auth" },
      argErrors: [],
    });
    assert.deepEqual(parseAnchor("<!-- triage:close #7 -->").args, {});
    assert.deepEqual(argSyntaxErrors(""), []);
    assert.deepEqual(argSyntaxErrors("reason=first reason=second"), [
      "reason is given more than once",
    ]);
    assert.match(argSyntaxErrors('reason="unterminated')[0], /^unparsed argument text /);

    for (const line of [
      "    <!-- triage:close #7 -->",
      "<!-- triage:close #7 --> trailing",
      "- <!-- triage:close #7 -->",
      null,
    ]) {
      assert.equal(parseAnchor(line), null, String(line));
    }
  });
});
