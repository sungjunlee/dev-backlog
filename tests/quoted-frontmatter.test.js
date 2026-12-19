const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { parseSimpleYaml } = require("../skills/dev-backlog/scripts/lib.js");
const { parseFrontmatter, resolveReportDate } = require("../skills/backlog-triage/scripts/triage-apply.js");

const date = "2026-04-18";
const generated = `generated: ${date}`;
const report = (source) => parseFrontmatter(`---\n${source}\n---\n`);

for (const quote of ['"', "'"]) {
  describe(`frontmatter after an open ${quote} value`, () => {
    const note = `note: ${quote}unfinished`;
    // On origin/main (ec08829), both readers accepted all seven cases.
    // The report kept every supplied date. The YAML reader lost it in row 1.
    for (const [boundary, lines, preserve] of [
      ["plain key", [generated], false],
      ["closed quoted key value", [`scope: ${quote}open${quote}`, generated], false],
      ["opening quote alone", [`scope: ${quote}`, generated], false],
      ["opening quote with indented end", [`scope: ${quote}`, `  open${quote}`, generated], false],
      ["indented continuation", [`  last${quote}`, generated], true],
      ["blank before continuation", ["", `  last${quote}`, generated], true],
      ["end of frontmatter", [], false],
    ]) {
      it(boundary, () => {
        const source = [note, ...lines].join("\n");
        if (!preserve) return assertRejected(source);
        const yaml = parseSimpleYaml(source);
        const frontmatter = report(source);
        for (const parsed of [yaml, frontmatter]) {
          assert.equal(parsed.note, `${quote}unfinished`);
          assert.equal(parsed.generated, date);
        }
        assert.equal(resolveReportDate(frontmatter, "2026-12-31T23:59:59Z"), date);
      });
    }

    it("rejects before a later opening quote can hide the report date", () => {
      for (const scope of [`scope: ${quote} #123${quote}`, `scope: ${quote}\n  open${quote}`]) {
        assertRejected([note, generated, scope].join("\n"));
      }
    });

    it("requires deeper indentation relative to the opening key", () => {
      for (const next of [`  scope :${quote}`, `scope:${quote}`, `  last${quote}`]) {
        assertRejected(["nested:", `  ${note}`, "", next].join("\n"));
      }
    });
  });
}

function assertRejected(source) {
  assert.throws(() => parseSimpleYaml(source), /Unterminated quoted YAML value for key "note"/, source);
  assert.throws(() => report(source), /Unterminated quoted frontmatter value for key "note" in report/, source);
}
