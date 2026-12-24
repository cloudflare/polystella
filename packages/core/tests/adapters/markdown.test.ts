import type { Root } from "mdast";
import { describe, expect, it, vi } from "vitest";

import {
  createMarkdownAdapter,
  markdownAdapter,
  parseMarkdown,
  parseMdx,
  MDX_RULES_VERSION,
  remarkMarkdownParser,
  splitMarkdownText,
  yamlAdapter,
  type MarkdownParser,
  type NormalizedMdxRules,
} from "../../src/adapters/index.js";
import { parseResponse } from "../../src/index.js";

describe("portable parser", () => {
  it("keeps Markdown and MDX syntax distinct", () => {
    expect(parseMarkdown('import Component from "./component.js";\n').children[0]?.type).toBe("paragraph");
    expect(parseMdx('import Component from "./component.js";\n').children[0]?.type).toBe("mdxjsEsm");
    expect(parseMarkdown("<Aside>\n\nBody\n\n</Aside>\n").children[0]?.type).toBe("html");
    expect(parseMdx("<Aside>\n\nBody\n\n</Aside>\n").children[0]?.type).toBe("mdxJsxFlowElement");
  });

  it("dispatches through an injected parser by extension", () => {
    const markdownRoot = { type: "root", children: [] } as Root;
    const mdxRoot = { type: "root", children: [] } as Root;
    const parser: MarkdownParser = {
      parseMarkdown: vi.fn(() => markdownRoot),
      parseMdx: vi.fn(() => mdxRoot),
    };
    const adapter = createMarkdownAdapter(parser);
    expect(adapter.parse("source", "file.md")).toBe(markdownRoot);
    expect(adapter.parse("source", "file.MDX")).toBe(mdxRoot);
    expect(parser.parseMarkdown).toHaveBeenCalledOnce();
    expect(parser.parseMdx).toHaveBeenCalledOnce();
  });

  it("uses Remark by default", () => {
    expect(markdownAdapter.parse("# Heading", "file.md")).toEqual(remarkMarkdownParser.parseMarkdown("# Heading"));
    expect(markdownAdapter.promptInstruction).toContain("Preserve markdown formatting markers exactly");
  });
});

describe("Markdown reconstruction", () => {
  const source = [
    "---",
    "title: Hello",
    "tags:",
    "  - First",
    "  - Second",
    "---",
    "",
    "# Heading",
    "",
    "A **formatted** [paragraph](/docs).",
  ].join("\n");
  const options = {
    sourcePath: "docs/example.md",
    translatableKeys: { "docs/**": ["title", "tags"] },
  };

  it("extracts stable body and frontmatter IDs and applies only their spans", () => {
    const parsed = markdownAdapter.parse(source, options.sourcePath);
    const segments = markdownAdapter.extractSegments(parsed, source, options);
    expect(segments).toEqual([
      { id: "body:0", text: "Heading", markup: "markdown", headingPath: ["Heading"] },
      { id: "body:1", text: "A **formatted** [paragraph](/docs).", markup: "markdown", headingPath: ["Heading"] },
      { id: "fm:title", text: "Hello" },
      { id: "fm:tags[0]", text: "First" },
      { id: "fm:tags[1]", text: "Second" },
    ]);
    const output = markdownAdapter.applyTranslations(
      parsed,
      source,
      new Map(segments.map((segment) => [segment.id, `X:${segment.text}`])),
      { topLevelAdditions: { aiTranslated: true } },
    );
    expect(output).toContain("title: X:Hello");
    expect(output).toContain("- X:First");
    expect(output).toContain("aiTranslated: true");
    expect(output).toContain("# X:Heading");
    expect(output).toContain("X:A **formatted** [paragraph](/docs).");
  });

  it.each([
    ['Say "www.example.com" now', "a.md"],
    ["# \u8bbf\u95ee\uff1awww.example.com", "a.md"],
    ["- \u201cwww.example.com\u201d", "a.mdx"],
    ['| "www.example.com" | b |\n|---|---|', "a.md"],
  ])("finds and replaces a text with an address right after punctuation: %s", (source, path) => {
    const page = `${source}\n\nNext\n`;
    const parsed = markdownAdapter.parse(page, path);
    const [first, ...others] = markdownAdapter.extractSegments(parsed, page, { sourcePath: path, translatableKeys: {} });
    expect(first?.text.length).toBeGreaterThan(10);
    expect(others.at(-1)?.text).toBe("Next");
    const written = markdownAdapter.applyTranslations(parsed, page, new Map([[first?.id ?? "", "Hallo"]]), { sourcePath: path });
    expect(written).toBe(page.replace(first?.text ?? "", "Hallo"));
    expect(splitMarkdownText(page).segments[0]?.text).toBe(first?.text);
  });

  it("returns source bytes unchanged without translations or additions", () => {
    const parsed = markdownAdapter.parse(source, options.sourcePath);
    expect(markdownAdapter.applyTranslations(parsed, source, new Map())).toBe(source);
  });

  it("applies generic additions idempotently", () => {
    const once = markdownAdapter.applyTranslations(markdownAdapter.parse(source, options.sourcePath), source, new Map(), {
      topLevelAdditions: { aiTranslated: true },
    });
    const twice = markdownAdapter.applyTranslations(markdownAdapter.parse(once, options.sourcePath), once, new Map(), {
      topLevelAdditions: { aiTranslated: true },
    });
    expect(twice).toBe(once);
  });

  it("adds generic frontmatter fields when existing frontmatter is empty", () => {
    const source = "---\n---\n\nBody.\n";
    const output = markdownAdapter.applyTranslations(markdownAdapter.parse(source, options.sourcePath), source, new Map(), {
      topLevelAdditions: { aiTranslated: true },
    });
    expect(output).toBe("---\naiTranslated: true\n---\n\nBody.\n");
  });

  it("groups by heading while preserving reference identity and order", () => {
    const groupedSource = "Lede.\n\n## First\n\nBody one.\n\n## Second\n\nBody two.\n";
    const parsed = markdownAdapter.parse(groupedSource, "docs/grouped.md");
    const segments = markdownAdapter.extractSegments(parsed, groupedSource, {
      sourcePath: "docs/grouped.md",
      translatableKeys: {},
    });
    const groups = markdownAdapter.groupSegments?.(parsed, segments) ?? [];
    expect(groups.map((group) => group.map((segment) => segment.id))).toEqual([["body:0"], ["body:1", "body:2"], ["body:3", "body:4"]]);
    expect(groups.flat().every((segment, index) => segment === segments[index])).toBe(true);
  });

  it.each([
    ["lists", "- First item\n- Second item with **bold** text.\n"],
    ["blockquote", "> Quoted text.\n>\n> Second paragraph.\n"],
    ["table", "| Name | Value |\n| --- | --- |\n| One | Two |\n"],
    ["footnote", "Text with a footnote.[^1]\n\n[^1]: Footnote body.\n"],
    ["code", "Paragraph.\n\n```ts\nconst value = 1;\n```\n"],
    ["html", "<aside>\n\nRaw HTML body.\n\n</aside>\n"],
    ["autolink", "See <https://example.com> for details.\n"],
    ["escapes", "Literal \\[brackets\\], S&P, and `inline code`.\n"],
  ])("round-trips representative %s syntax byte-for-byte", (_name, fixture) => {
    const parsed = markdownAdapter.parse(fixture, "docs/fixture.md");
    markdownAdapter.extractSegments(parsed, fixture, { sourcePath: "docs/fixture.md", translatableKeys: {} });
    expect(markdownAdapter.applyTranslations(parsed, fixture, new Map())).toBe(fixture);
  });
});

describe("frontmatter keys that look like a path or a marker", () => {
  const sourcePath = "docs/keys.md";
  const translate = (source: string, keys: string[]) => {
    const parsed = markdownAdapter.parse(source, sourcePath);
    const segments = markdownAdapter.extractSegments(parsed, source, { sourcePath, translatableKeys: { "docs/**": keys } });
    const ids = segments.map(({ id }) => id);
    const reply = segments.map(({ id, text }) => `@@${id}@@\nX ${text}`).join("\n\n");
    const output = markdownAdapter.applyTranslations(parsed, source, parseResponse(reply, ids), { sourcePath });
    return { ids, frontmatter: yamlAdapter.parse(output.split("---\n")[1] ?? "") };
  };

  it("writes each translation back to the key it came from", () => {
    const source =
      '---\ntags: [a, b]\n"tags[0]": c\n"list[1]": [d, e]\n"a[b": [f]\n"user@site": g\n"@@": [h]\n"end ": i\n\'["q"]\': j\n---\n';
    const { ids, frontmatter } = translate(source, ["tags", "tags[0]", "list[1]", "a[b", "user@site", "@@", "end ", '["q"]']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(frontmatter).toEqual({
      tags: ["X a", "X b"],
      "tags[0]": "X c",
      "list[1]": ["X d", "X e"],
      "a[b": ["X f"],
      "user@site": "X g",
      "@@": ["X h"],
      "end ": "X i",
      '["q"]': "X j",
    });
  });

  const oddKeys = [
    'say "hi"',
    "back\\slash",
    "tab\there",
    "line\nbreak",
    "bell\u0007",
    '["a"]b',
    '["tags"][0]',
    "a@b@@c",
    "x\\u0040y",
    "",
    "[0]",
  ];

  it("writes the translation of an empty key back to it", () => {
    const { ids, frontmatter } = translate('---\n{"": "one", "a": "two"}\n---\n', ["", "a"]);
    expect(ids).toEqual(["fm:", "fm:a"]);
    expect(frontmatter).toEqual({ "": "X one", a: "X two" });
  });

  type Entry = (key: string) => Record<string, string | string[]>;
  it.each<[string, Entry, Entry]>([
    ["a string", (key: string) => ({ [key]: "one" }), (key: string) => ({ [key]: "X one" })],
    ["a list", (key: string) => ({ [key]: ["one", "two"] }), (key: string) => ({ [key]: ["X one", "X two"] })],
  ])("gives each odd key its own id, with %s", (_name, value, expected) => {
    const data = Object.assign({ tags: ["t"] }, ...oddKeys.map(value));
    const { ids, frontmatter } = translate(`---\n${JSON.stringify(data)}\n---\n`, ["tags", ...oddKeys]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => !/[@\n]/.test(id))).toBe(true);
    expect(frontmatter).toEqual(Object.assign({ tags: ["X t"] }, ...oddKeys.map(expected)));
  });

  it("keeps the ids of keys that already worked", () => {
    const { ids } = translate(
      '---\na.b: x\n"x[y]": x\n"c]": x\n"*": x\nog title: [x]\n"[0]": x\n"a[b[0]": x\n"t\\tb": x\n"end ": [x]\n---\n',
      ["a.b", "x[y]", "c]", "*", "og title", "[0]", "a[b[0]", "t\tb", "end "],
    );
    expect(ids).toEqual(["fm:a.b", "fm:x[y]", "fm:c]", "fm:*", "fm:og title[0]", "fm:[0]", "fm:a[b[0]", "fm:t\tb", "fm:end [0]"]);
  });
});

describe("byte order mark", () => {
  const BOM = "\uFEFF";
  const apply = (source: string, sourcePath: string) => {
    const parsed = markdownAdapter.parse(source, sourcePath);
    const segments = markdownAdapter.extractSegments(parsed, source, { sourcePath, translatableKeys: { "**": ["title"] } });
    const translations = new Map(segments.map(({ id, text }) => [id, `X ${text}`]));
    const topLevelAdditions = { aiTranslated: true };
    return {
      segments,
      output: markdownAdapter.applyTranslations(parsed, source, translations, { sourcePath }),
      marked: markdownAdapter.applyTranslations(parsed, source, translations, { sourcePath, topLevelAdditions }),
      untouched: markdownAdapter.applyTranslations(parsed, source, new Map(), { sourcePath }),
    };
  };

  it.each([
    ["docs/a.md", "Hello\n\n- one\n"],
    ["docs/a.md", "---\ntitle: Hi\ndate: 2020-01-01\n---\n\n# Hello\n"],
    ["docs/a.mdx", 'import A from "./a";\n\n<A>\n\nHello <b>you</b>\n\n</A>\n'],
  ])("reads and writes %s as it does without one, and keeps it first", (sourcePath, source) => {
    const plain = apply(source, sourcePath);
    const marked = apply(BOM + source, sourcePath);
    expect(marked.segments).toEqual(plain.segments);
    expect(marked.output).toBe(BOM + plain.output);
    expect(marked.marked).toBe(BOM + plain.marked);
    expect(marked.untouched).toBe(BOM + source);
  });

  it.each([
    ["only front matter", "docs/a.md", "---\ntitle: Hi\n---\n"],
    ["only front matter, no final line break", "docs/a.md", "---\ntitle: Hi\n---"],
  ])("reads and writes a file with %s", (_name, sourcePath, source) => {
    const plain = apply(source, sourcePath);
    const marked = apply(BOM + source, sourcePath);
    expect(marked.segments).toEqual([{ id: "fm:title", text: "Hi" }]);
    expect(marked.output).toBe(BOM + plain.output);
    expect(marked.output).toContain("title: X Hi");
    expect(marked.marked).toBe(BOM + plain.marked);
  });

  it("adds front matter after the mark when the file had none", () => {
    expect(apply(`${BOM}Hello\n`, "docs/a.md").marked).toBe(`${BOM}---\naiTranslated: true\n---\n\nX Hello\n`);
  });

  it("reads MDX attributes and static data at the right places", () => {
    const rules: NormalizedMdxRules = {
      version: MDX_RULES_VERSION,
      htmlAttributes: { "*": ["alt"] },
      components: { Callout: { props: ["title"] } },
      data: { "docs/**": { features: ["[].title"] } },
    };
    const source = [
      "export const features = [",
      '  { title: "Fast setup", icon: "rocket" },',
      "];",
      "",
      '<img alt="Diagram" src="/d.png" />',
      '<Callout title="Notice" type="warning" />',
      "",
      'Hello <img alt="Inline" src="/i.png" /> you',
      "",
    ].join("\n");
    const run = (text: string) => {
      const parsed = markdownAdapter.parse(text, "docs/a.mdx");
      const options = { sourcePath: "docs/a.mdx", translatableKeys: {}, mdxRules: rules };
      const segments = markdownAdapter.extractSegments(parsed, text, options);
      const translations = new Map(segments.map(({ id, text: value }) => [id, `X ${value}`]));
      return { segments, output: markdownAdapter.applyTranslations(parsed, text, translations, options) };
    };
    const plain = run(source);
    const marked = run(BOM + source);
    expect(plain.segments.length).toBeGreaterThanOrEqual(5);
    expect(marked.segments).toEqual(plain.segments);
    expect(marked.output).toBe(BOM + plain.output);
    expect(marked.output).toContain('title: "X Fast setup"');
    expect(marked.output).toContain('alt="X Diagram"');
  });

  it("treats a mark that is not first as text", () => {
    const source = `Hello\n\n${BOM}World\n`;
    const parsed = markdownAdapter.parse(source, "docs/a.md");
    const segments = markdownAdapter.extractSegments(parsed, source, { sourcePath: "docs/a.md", translatableKeys: {} });
    expect(segments.map(({ text }) => text)).toEqual(["Hello", `${BOM}World`]);
    const translations = new Map(segments.map(({ id, text }) => [id, `X ${text}`]));
    expect(markdownAdapter.applyTranslations(parsed, source, translations, { sourcePath: "docs/a.md" })).toBe(`X Hello\n\nX ${BOM}World\n`);
  });

  it("hands an injected parser the text the offsets are read against", () => {
    const parser: MarkdownParser = { parseMarkdown: vi.fn(parseMarkdown), parseMdx: vi.fn(parseMdx) };
    const adapter = createMarkdownAdapter(parser);
    adapter.parse(`${BOM}Hello`, "a.md");
    adapter.parse(`${BOM}Hello`, "a.mdx");
    expect(parser.parseMarkdown).toHaveBeenCalledWith("Hello");
    expect(parser.parseMdx).toHaveBeenCalledWith("Hello");
  });

  it("splits a Markdown string at the right places", () => {
    const split = splitMarkdownText(`${BOM}Hello\n`);
    expect(split.segments.map(({ text }) => text)).toEqual(["Hello"]);
    expect(split.apply(new Map([["body:0", "Olá"]]))).toBe(`${BOM}Olá\n`);
  });
});

it("never prints frontmatter content as a warning, and still throws on broken YAML", () => {
  const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  const extract = (source: string) =>
    markdownAdapter.extractSegments(parseMarkdown(source), source, { sourcePath: "a.md", translatableKeys: { "**": ["title"] } });
  try {
    const source = "---\ntitle: !unknown Private text\n---\n";
    expect(extract(source)).toEqual([{ id: "fm:title", text: "Private text" }]);
    markdownAdapter.applyTranslations(parseMarkdown(source), source, new Map([["fm:title", "X"]]));
    expect(emitWarning).not.toHaveBeenCalled();
  } finally {
    emitWarning.mockRestore();
  }
  expect(() => extract("---\ntitle: [unclosed\n---\n")).toThrow();
});
