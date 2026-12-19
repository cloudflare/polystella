import { describe, expect, it } from "vitest";

import {
  expandPath,
  formatPath,
  parsePath,
  readAtPath,
  resolveConcretePaths,
  writeAtPath,
  type PathSegment,
} from "../../src/adapters/index.js";

describe("key paths", () => {
  it("parses and formats dotted, indexed, and wildcard paths", () => {
    expect(parsePath("items[3].title")).toEqual({ segments: ["items", 3, "title"], hasWildcard: false });
    expect(parsePath("paths.*.summary")).toEqual({ segments: ["paths", "*", "summary"], hasWildcard: true });
    expect(formatPath(["items", 3, "title"])).toBe("items[3].title");
  });

  it("rejects malformed paths", () => {
    for (const path of ["", ".title", "a..b", "a.", "a[nope]", "a[0", "items[0]title"]) {
      expect(() => parsePath(path)).toThrow();
    }
  });

  it("expands composed array and object wildcards in source order", () => {
    const data = {
      paths: {
        first: [{ summary: "a" }, { summary: "b" }],
        second: [{ summary: "c" }],
      },
    };
    expect(expandPath("paths.*[*].summary", data)).toEqual(["paths.first[0].summary", "paths.first[1].summary", "paths.second[0].summary"]);
  });

  it("reads and writes concrete paths", () => {
    const data = { nested: { items: [{ title: "before" }] } };
    const path = ["nested", "items", 0, "title"] as const;
    expect(readAtPath(data, path)).toBe("before");
    writeAtPath(data, path, "after");
    expect(readAtPath(data, path)).toBe("after");
  });

  it("unions matching glob rules and deduplicates concrete paths", () => {
    const paths = resolveConcretePaths({
      parsed: { items: [{ title: "a" }, { title: "b" }] },
      sourcePath: "data/items.json",
      translatableKeys: {
        "data/**": ["items[*].title"],
        "**/*.json": ["items[0].title"],
      },
    });
    expect(paths).toEqual(["items[0].title", "items[1].title"]);
  });

  it("blocks prototype-chain traversal and writes", () => {
    for (const reserved of ["__proto__", "prototype", "constructor"]) {
      expect(() => parsePath(`a.${reserved}.value`)).toThrow(/reserved/);
    }
    expect(readAtPath({}, ["__proto__"])).toBeUndefined();
    expect(() => writeAtPath({}, ["__proto__"], { polluted: true })).toThrow(/reserved/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("parses quoted keys with JSON escapes, brackets, backslashes and neighbours", () => {
    const parsed = (path: string) => parsePath(path).segments;
    expect(parsed('["a\\"b"]')).toEqual(['a"b']);
    expect(parsed('["a\\\\b"]')).toEqual(["a\\b"]);
    // An escaped backslash right before the closing quote must not swallow it.
    expect(parsed('["end\\\\"].next')).toEqual(["end\\", "next"]);
    expect(parsed('["a]b"][1]')).toEqual(["a]b", 1]);
    expect(parsed('["caf\\u00e9"]["日本"]')).toEqual(["café", "日本"]);
    expect(parsed('["a\\u0040b"]')).toEqual(["a@b"]);
    expect(parsed('[""]')).toEqual([""]);
    expect(parsed('x["y"].z["w"]')).toEqual(["x", "y", "z", "w"]);
    expect(parsed('["a"]["b"]')).toEqual(["a", "b"]);
    // Inside quotes, wildcard and reserved-looking spellings are plain keys.
    expect(parsePath('["*"]')).toEqual({ segments: ["*"], hasWildcard: false });
    expect(parsePath('["**"].x')).toEqual({ segments: ["**", "x"], hasWildcard: false });
  });

  it("rejects malformed quoted keys and keeps reserved names reserved inside quotes", () => {
    for (const path of ['["a"', '["a', '["a"]b', '["a"].', '["a" ]', '["a"]]', "[]", '[""', '["a\\"]', '["\\x"]', "['a']"]) {
      expect(() => parsePath(path), path).toThrow(/malformed key path/);
    }
    for (const reserved of ["__proto__", "prototype", "constructor"]) {
      expect(() => parsePath(`["${reserved}"]`)).toThrow(/reserved/);
      expect(() => parsePath(`a["${reserved}"].b`)).toThrow(/reserved/);
    }
    expect(() => parsePath("a.**.b")).toThrow('"**" must be the last segment');
    expect(() => parsePath("items[*]**")).toThrow(/malformed key path/);
    expect(() => parsePath('["**"].**.x')).toThrow('"**" must be the last segment');
  });

  it("parses the root path `.` as the document itself", () => {
    expect(parsePath(".")).toEqual({ segments: [], hasWildcard: false });
    expect(readAtPath("hello", [])).toBe("hello");
    expect(expandPath(".", "hello")).toEqual(["."]);
    expect(() => writeAtPath({}, [], "x")).toThrow(/empty path/);
    expect(() => parsePath("..")).toThrow();
    expect(() => parsePath("./a")).toThrow();
  });

  it('reads `["*"]` as a literal key while `*` stays a wildcard', () => {
    const data = { "*": ["a", "b"], other: ["c"], x: { "*": 1 }, y: { z: 1 } };
    expect(expandPath('["*"][*]', data)).toEqual(['["*"][0]', '["*"][1]']);
    expect(expandPath("*[*]", { ...data, x: [], y: "s" })).toEqual(["*[0]", "*[1]", "other[0]"]);
    // A wildcard next to a literal `*` key: only the objects that own the key match.
    expect(expandPath('*["*"]', data)).toEqual(['x["*"]']);
    expect(expandPath('["*"]', data)).toEqual(['["*"]']);
    expect(readAtPath(data, parsePath('["*"][1]').segments as PathSegment[])).toBe("b");
    // A missing literal key matches nothing instead of falling back to the wildcard.
    expect(expandPath('["*"][*]', { a: ["x"] })).toEqual([]);
  });

  it("`**` selects strings at every depth, and nothing for scalars, empties or missing parents", () => {
    expect(expandPath("**", "hello")).toEqual(["."]);
    expect(expandPath("**", 3)).toEqual([]);
    expect(expandPath("**", null)).toEqual([]);
    expect(expandPath("**", {})).toEqual([]);
    expect(expandPath("**", [])).toEqual([]);
    expect(expandPath("a.**", { a: null })).toEqual([]);
    expect(expandPath("a.**", { b: "x" })).toEqual([]);
    expect(expandPath("a.**", { a: "x" })).toEqual(["a"]);
    expect(expandPath("**", ["a", [["b"]], { c: [null, "d", 1] }])).toEqual(["[0]", "[1][0][0]", "[2].c[1]"]);
    expect(expandPath("items[*].**", { items: [{ a: "x", b: { c: "y" } }, "z", 4] })).toEqual(["items[0].a", "items[0].b.c", "items[1]"]);
    expect(expandPath('["a.b"].**', { "a.b": { c: "x" }, a: { b: { c: "no" } } })).toEqual(['["a.b"].c']);
  });

  it("quotes only the keys that need it, and every `**` path reads back its own value", () => {
    const odd = [
      "plain",
      "café",
      "日本語",
      "emoji 🎉",
      "has space",
      " leading",
      "trailing ",
      "tab\tinside",
      "\ttab-edge",
      "nl\nx",
      "cr\rx",
      "nul\u0000x",
      "del\u007fx",
      "c1\u0085x",
      "line\u2028sep",
      "para\u2029sep",
      "nbsp\u00a0x",
      "\u00a0edge",
      "dot.ted",
      "br[acket",
      "close]",
      "at@sign",
      "@@",
      'quote"d',
      "back\\slash",
      "back\\",
      "*",
      "**",
      "a*b",
      "",
      "0",
      "-1",
    ];
    const data = Object.fromEntries(odd.map((key) => [key, `v:${key}`]));
    const paths = expandPath("**", data);
    expect(paths).toHaveLength(odd.length);
    expect(new Set(paths).size).toBe(odd.length);
    // Integer-like keys sort first in a JS object, so pair each path with the key in object order.
    const keys = Object.keys(data);
    for (const [index, path] of paths.entries()) {
      const key = keys[index] as string;
      expect(readAtPath(data, parsePath(path).segments as PathSegment[]), JSON.stringify(key)).toBe(`v:${key}`);
      expect(path).not.toMatch(/[@\n\r]/);
    }
    // Plain keys stay bare, so most ids are unchanged.
    expect(paths).toContain("plain");
    expect(paths).toContain("café");
    expect(paths).toContain("a*b");
    expect(paths).toContain("0");
    expect(paths).toContain('["*"]');
    expect(paths).toContain('["**"]');
  });

  it("quotes odd keys at every depth and in the middle of a path", () => {
    const data = { "a.b": [{ "*": { "": "deep" } }], list: ["x"] };
    expect(expandPath("**", data)).toEqual(['["a.b"][0]["*"][""]', "list[0]"]);
    expect(expandPath('["a.b"][*].**', data)).toEqual(['["a.b"][0]["*"][""]']);
  });

  it("keeps rules with only `*` and `[*]` on the unquoted spelling they always had", () => {
    const data = { "a.b": { c: "x" }, "*": { c: "y" }, "": { c: "z" }, "p q": { c: "w" } };
    expect(expandPath("*.c", data)).toEqual(["a.b.c", "*.c", ".c", "p q.c"]);
    expect(expandPath("*[*]", { x: ["a"], "k.l": ["b"] })).toEqual(["x[0]", "k.l[0]"]);
    // No wildcard: returned verbatim, even when spelled in a way `**` would never produce.
    expect(expandPath("plain.key", data)).toEqual(["plain.key"]);
    expect(expandPath('["a.b"]', data)).toEqual(['["a.b"]']);
  });

  it("writes a wildcard-free quoted rule in the same spelling `**` would give the field", () => {
    expect(expandPath('["title"]', {})).toEqual(["title"]);
    expect(expandPath('x["y"]["z"][2]', {})).toEqual(["x.y.z[2]"]);
    expect(expandPath('["a\\u0040b"]', {})).toEqual(['["a\\u0040b"]']);
    expect(expandPath('[""]["*"]', {})).toEqual(['[""]["*"]']);
  });

  it("deduplicates `**` against explicit and wildcard rules that name the same fields", () => {
    const parsed = { title: "T", "a.b": "D", items: [{ label: "L" }], n: 1 };
    expect(
      resolveConcretePaths({
        parsed,
        sourcePath: "data/x.json",
        translatableKeys: {
          "data/**": ['["title"]', '["a.b"]', "items[*].label"],
          "**/*.json": ["**", "items[0].label"],
        },
      }),
    ).toEqual(["title", '["a.b"]', "items[0].label"]);
  });
});
