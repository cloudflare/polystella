import { getSchema } from "@tiptap/core";
import { MarkdownManager } from "@tiptap/markdown";
import { describe, expect, it } from "vitest";
import { RULES } from "../dev/sample";
import { instructionKit, literalMarkup, unescapeMarkdown } from "./MarkdownEditor";

const extensions = [instructionKit];
getSchema(extensions);
const markdown = new MarkdownManager({ extensions });
const roundTrip = (text: string) => unescapeMarkdown(markdown.serialize(markdown.parse(literalMarkup(text))));

describe("instruction editor", () => {
  it("writes every seeded instruction back unchanged, so editing one line doesn't rewrite the rest", () => {
    for (const rule of RULES) expect(roundTrip(rule.instruction), rule.id).toBe(rule.instruction);
  });

  it("keeps characters the model should see as typed", () => {
    expect(roundTrip("R&D uses `a < b` and [brackets] and snake_case")).toBe("R&D uses `a < b` and [brackets] and snake_case");
  });

  it("keeps nested and numbered lists, bold inside items, and code with * or _", () => {
    for (const text of [
      "- a\n  - b\n    - c\n- d",
      "1. one\n2. two\n   1. sub\n3. three",
      "- **Bold** item\n- plain **b** end",
      "- `a*b*c`\n- `_x_` and `snake_case`",
    ])
      expect(roundTrip(text)).toBe(text);
  });

  it("gives back what the user typed, including backslashes and entity-looking text", () => {
    for (const typed of ["C:\\temp\\new", "a \\ b", "\\*", "&lt; and &amp; and &gt;", "<b> & </b>", "*word*", "[a](b)"]) {
      const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: typed }] }] };
      expect(unescapeMarkdown(markdown.serialize(doc)), typed).toBe(typed);
    }
  });

  // Reloading text that contains an escape-looking literal changes it; the model would read different text.
  it("keeps tags and entity-looking text after reopening the editor", () => {
    for (const text of ["Keep <b> tags and <placeholder> as is", "&lt; and &amp; stay literal", "R&D, a < b, `<code> & more`"])
      expect(roundTrip(text)).toBe(text);
  });

  it("doesn't treat an escaped backtick as the start of a code span", () => {
    expect(literalMarkup("\\` <b> `x < y`")).toBe("\\` &lt;b> `x < y`");
    expect(literalMarkup("\\\\`a < b`")).toBe("\\\\`a < b`");
  });

  it.fails("a saved literal `\\*` is unchanged after reopening the editor", () => {
    expect(roundTrip("\\*")).toBe("\\*");
  });
});
