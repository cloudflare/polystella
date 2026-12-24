import { describe, expect, it, vi } from "vitest";

import { jsonAdapter, tomlAdapter, yamlAdapter, type FileAdapter } from "../../src/adapters/index.js";

interface FormatCase {
  name: string;
  adapter: FileAdapter<unknown>;
  source: string;
  expected: string;
}

const formatCases: FormatCase[] = [
  {
    name: "JSON",
    adapter: jsonAdapter,
    source: '{"title":"Hello","nested":{"body":"World"}}',
    expected: '{\n  "title": "X:Hello",\n  "nested": {\n    "body": "X:World",\n    "aiTranslated": true\n  }\n}',
  },
  {
    name: "YAML",
    adapter: yamlAdapter,
    source: "title: Hello\nnested:\n  body: World\n",
    expected: "title: X:Hello\nnested:\n  body: X:World\n  aiTranslated: true\n",
  },
  {
    name: "TOML",
    adapter: tomlAdapter as FileAdapter<unknown>,
    source: 'title = "Hello"\n\n[nested]\nbody = "World"\n',
    expected: 'title = "X:Hello"\n\n[nested]\nbody = "X:World"\naiTranslated = true\n',
  },
];

describe.each(formatCases)("$name adapter", ({ adapter, source, expected }) => {
  const options = { sourcePath: "content/entry.data", translatableKeys: { "content/**": ["title", "nested.body"] } };

  it("matches the Step 1 reconstruction fixture", () => {
    const parsed = adapter.parse(source);
    const segments = adapter.extractSegments(parsed, source, options);
    expect(segments).toEqual([
      { id: "title", text: "Hello" },
      { id: "nested.body", text: "World" },
    ]);
    const translations = new Map(segments.map((segment) => [segment.id, `X:${segment.text}`]));
    expect(adapter.applyTranslations(parsed, source, translations, { topLevelAdditions: { aiTranslated: true } })).toBe(expected);
  });

  it("does not mutate parsed input and generic additions are idempotent", () => {
    const parsed = adapter.parse(source);
    const snapshot = structuredClone(parsed);
    const once = adapter.applyTranslations(parsed, source, new Map(), { topLevelAdditions: { aiTranslated: true } });
    expect(parsed).toEqual(snapshot);
    const twice = adapter.applyTranslations(adapter.parse(once), once, new Map(), { topLevelAdditions: { aiTranslated: true } });
    expect(twice).toBe(once);
  });
});

describe("structured wildcard extraction", () => {
  it.each([
    [jsonAdapter, '{"items":[{"title":"First"},{"title":"Second"}]}'],
    [yamlAdapter, "items:\n  - title: First\n  - title: Second\n"],
    [tomlAdapter, '[[items]]\ntitle = "First"\n\n[[items]]\ntitle = "Second"\n'],
  ] as const)("expands wildcards and ignores non-string fields", (adapter, source) => {
    const portableAdapter = adapter as FileAdapter<unknown>;
    const parsed = portableAdapter.parse(source);
    const segments = portableAdapter.extractSegments(parsed, source, {
      sourcePath: "data/items",
      translatableKeys: { "data/**": ["items[*].title", "items[*].missing"] },
    });
    expect(segments).toEqual([
      { id: "items[0].title", text: "First" },
      { id: "items[1].title", text: "Second" },
    ]);
  });

  it("injects generic additions into top-level JSON and YAML sequence entries", () => {
    for (const [adapter, source] of [
      [jsonAdapter, '[{"id":"a","title":"First"},{"id":"b","title":"Second"}]'],
      [yamlAdapter, "- id: a\n  title: First\n- id: b\n  title: Second\n"],
    ] as const) {
      const portableAdapter = adapter as FileAdapter<unknown>;
      const output = portableAdapter.applyTranslations(portableAdapter.parse(source), source, new Map(), {
        topLevelAdditions: { aiTranslated: true },
      });
      expect(output.match(/aiTranslated/g)).toHaveLength(2);
    }
  });

  it("leaves scalar roots valid and rejects invalid translation paths", () => {
    expect(jsonAdapter.applyTranslations(jsonAdapter.parse('"value"'), '"value"', new Map(), { topLevelAdditions: { marker: true } })).toBe(
      '"value"',
    );
    expect(yamlAdapter.applyTranslations(yamlAdapter.parse("value\n"), "value\n", new Map(), { topLevelAdditions: { marker: true } })).toBe(
      "value\n",
    );
    const parsed = jsonAdapter.parse('{"entry":{"title":"Hello"}}');
    expect(() => jsonAdapter.applyTranslations(parsed, "", new Map([["entry.missing.title", "X"]]))).toThrow(/null\/undefined/);
  });
});

describe("`**` and quoted keys in YAML and TOML", () => {
  const sourcePath = "data/doc";
  const select = (adapter: FileAdapter<unknown>, source: string, fields: string[]) => {
    const parsed = adapter.parse(source);
    const segments = adapter.extractSegments(parsed, source, { sourcePath, translatableKeys: { [sourcePath]: fields } });
    return {
      parsed,
      segments,
      apply: (prefix: string) => adapter.applyTranslations(parsed, source, new Map(segments.map(({ id, text }) => [id, prefix + text]))),
    };
  };

  it("replaces a YAML root string, and translates a YAML root sequence, through `**`", () => {
    const root = select(yamlAdapter as FileAdapter<unknown>, "Welcome\n", ["**"]);
    expect(root.segments).toEqual([{ id: ".", text: "Welcome" }]);
    expect(root.apply("PT:")).toBe("PT:Welcome\n");

    const explicit = select(yamlAdapter as FileAdapter<unknown>, "Welcome\n", ["."]);
    expect(explicit.segments).toEqual([{ id: ".", text: "Welcome" }]);

    const sequence = select(yamlAdapter as FileAdapter<unknown>, "- Open\n- [Closed, 3]\n- label: Shelf\n  count: 2\n", ["**"]);
    expect(sequence.segments.map(({ id }) => id)).toEqual(["[0]", "[1][0]", "[2].label"]);
    expect(yamlAdapter.parse(sequence.apply("PT:"))).toEqual(["PT:Open", ["PT:Closed", 3], { label: "PT:Shelf", count: 2 }]);
  });

  it("reads a YAML quoted dotted key as one key, and `**` ids round-trip", () => {
    const source = '"a.b": dotted\na:\n  b: nested\n"*": star\n';
    expect(select(yamlAdapter as FileAdapter<unknown>, source, ['["a.b"]']).segments).toEqual([{ id: '["a.b"]', text: "dotted" }]);
    const all = select(yamlAdapter as FileAdapter<unknown>, source, ["**"]);
    expect(all.segments.map(({ id }) => id)).toEqual(['["a.b"]', "a.b", '["*"]']);
    expect(yamlAdapter.parse(all.apply("PT:"))).toEqual({ "a.b": "PT:dotted", a: { b: "PT:nested" }, "*": "PT:star" });
  });

  it("selects every TOML string with `**`, nested tables and arrays of tables included", () => {
    const source = 'title = "Hello"\ncount = 3\ntags = ["x", "y"]\n\n[nested]\nbody = "World"\nflag = true\n\n[[items]]\nname = "First"\n';
    const all = select(tomlAdapter as FileAdapter<unknown>, source, ["**"]);
    expect(all.segments.map(({ id }) => id)).toEqual(["title", "tags[0]", "tags[1]", "nested.body", "items[0].name"]);
    expect(tomlAdapter.parse(all.apply("PT:"))).toEqual({
      title: "PT:Hello",
      count: 3,
      tags: ["PT:x", "PT:y"],
      nested: { body: "PT:World", flag: true },
      items: [{ name: "PT:First" }],
    });
    expect(select(tomlAdapter as FileAdapter<unknown>, source, ["nested.**"]).segments).toEqual([{ id: "nested.body", text: "World" }]);
  });

  it("keeps a TOML quoted dotted key apart from the nested table of the same spelling", () => {
    const source = '"a.b" = "dotted"\n\n[a]\nb = "nested"\n';
    expect(select(tomlAdapter as FileAdapter<unknown>, source, ['["a.b"]']).segments).toEqual([{ id: '["a.b"]', text: "dotted" }]);
    expect(select(tomlAdapter as FileAdapter<unknown>, source, ["a.b"]).segments).toEqual([{ id: "a.b", text: "nested" }]);
    const all = select(tomlAdapter as FileAdapter<unknown>, source, ["**"]);
    expect(all.segments.map(({ id }) => id)).toEqual(['["a.b"]', "a.b"]);
    expect(tomlAdapter.parse(all.apply("PT:"))).toEqual({ "a.b": "PT:dotted", a: { b: "PT:nested" } });
  });
});

describe("values nobody asked to translate", () => {
  it("keeps every kind of TOML date and time, at the top level, in tables and in arrays", () => {
    const source = [
      "day = 1979-05-27",
      "hour = 07:32:00.000",
      "local = 1979-05-27T07:32:00.000",
      "offset = 1979-05-27T00:32:00.000-07:00",
      "utc = 1979-05-27T07:32:00.000Z",
      "days = [ 1979-05-27, 1979-05-28 ]",
      "",
      "[event]",
      'title = "Launch"',
      "day = 1979-05-27",
      "",
      "[[event.slots]]",
      "at = 09:00:00.000",
      "",
    ].join("\n");
    const parsed = tomlAdapter.parse(source);
    const translations = new Map([["event.title", "Lançamento"]]);
    const apply = () => tomlAdapter.applyTranslations(parsed, source, translations, { topLevelAdditions: { aiTranslated: true } });
    const expected = source
      .replace("Launch", "Lançamento")
      .replace("day = 1979-05-27\n\n[[", "day = 1979-05-27\naiTranslated = true\n\n[[");
    expect(apply()).toBe(expected);
    expect(apply()).toBe(expected);
    expect(parsed.day).not.toHaveProperty("aiTranslated");
    expect(tomlAdapter.extractSegments(parsed, source, { sourcePath: "a", translatableKeys: { a: ["event.title"] } })).toEqual([
      { id: "event.title", text: "Launch" },
    ]);
  });

  it("keeps dates in nested arrays of tables and inline tables, and a table named `__proto__`", () => {
    const source = [
      'title = "Launch"',
      "",
      "[__proto__]",
      "day = 1979-05-27",
      "",
      "[[stage]]",
      "start = 1979-05-27T07:32:00.000",
      "",
      "[[stage.step]]",
      "at = 07:32:00.000",
      "",
      "[[stage.step]]",
      "[stage.step.window]",
      "from = 1979-05-27",
      "until = [ 1979-05-27T00:32:00.000-07:00, 1979-05-27T07:32:00.000Z ]",
      "",
    ].join("\n");
    const parsed = tomlAdapter.parse(source);
    const output = tomlAdapter.applyTranslations(parsed, source, new Map([["title", "Lançamento"]]), {
      topLevelAdditions: { aiTranslated: true },
    });
    expect(output).toBe(source.replace("Launch", "Lançamento").replace("day = 1979-05-27\n", "day = 1979-05-27\naiTranslated = true\n"));
    expect(Object.hasOwn({}, "day")).toBe(false);
    expect(({} as Record<string, unknown>).day).toBeUndefined();
  });

  it.each(["title: !unknown Private text\n", "? [Private, text]\n: value\n"])("never prints YAML content as a warning: %j", (source) => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      yamlAdapter.parse(source);
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
    expect(() => yamlAdapter.parse("title: [unclosed\n")).toThrow();
  });

  it.each(["title: [unclosed\n", "a: 1\na: 2\n", "a: *missing\n", "a: !unknown x\nb: [\n"])(
    "still throws on a YAML error: %j",
    (source) => {
      const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
      try {
        expect(() => yamlAdapter.parse(source)).toThrow();
        expect(emitWarning).not.toHaveBeenCalled();
      } finally {
        emitWarning.mockRestore();
      }
    },
  );
});
