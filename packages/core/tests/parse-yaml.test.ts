import { parse, stringify } from "yaml";
import { describe, expect, it, vi } from "vitest";

import { parseYaml } from "../src/parse-yaml.js";

/** What a reader gives back, as text that also shows which values are one shared object. */
function outcome(read: (source: string) => unknown, source: string): string {
  try {
    const value = read(source);
    return `${stringify(value)}\n${JSON.stringify(value)}`;
  } catch (error) {
    if (!(error instanceof Error)) return "not an error";
    const { code, linePos } = error as { code?: unknown; linePos?: unknown };
    return JSON.stringify([error.name, error.message, code, linePos]);
  }
}
const yamlsOwn = (source: string): unknown => parse(source, { logLevel: "error" });

/** Same numbers every run, so a failing document can be found again. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
    return Math.floor((state / 0x8000_0000) * below);
  };
}

const KEYS = [
  "a",
  "b",
  "c",
  "<<",
  "1",
  '"1"',
  "'true'",
  "1.0",
  "true",
  "null",
  "~",
  ".nan",
  "__proto__",
  "constructor",
  '"a"',
  "a b",
  "2024-01-01",
];
const SCALARS = ["x", "1", "0x1F", "1.5", "true", "", "null", "'q'", '"d"', ".nan", "9007199254740993", "!odd y", "2024-01-01", "[]", "{}"];
const ANCHORS = ["p", "q", "r", "s"];

function randomDocument(pick: (below: number) => number): string {
  const one = (list: readonly string[]): string => list[pick(list.length)] ?? "";
  const anchor = (): string => (pick(4) === 0 ? `&${one(ANCHORS)} ` : "");
  const flow = (depth: number): string => {
    const kind = pick(depth > 2 ? 4 : 8);
    if (kind < 2) return `*${one(ANCHORS)} `;
    if (kind < 4) return anchor() + one(SCALARS);
    const size = pick(4);
    if (kind < 6) return `${anchor()}[${Array.from({ length: size }, () => flow(depth + 1)).join(", ")}]`;
    return `${anchor()}{${Array.from({ length: size }, () => `${pick(12) === 0 ? flow(2) : one(KEYS)} : ${flow(depth + 1)}`).join(", ")}}`;
  };
  const lines: string[] = [];
  if (pick(5) === 0) lines.push("%YAML 1.1", "---");
  // Four anchors defined first, so most aliases have one.
  lines.push(...ANCHORS.filter(() => pick(8) > 0).map((name) => `${name}: &${name} ${flow(1)}`.replace(/(&\w) [&*]\w /, "$1 ")));
  for (let i = pick(8); i > 0; i -= 1) {
    const key = pick(10) === 0 ? `? ${flow(1)}\n` : pick(3) === 0 ? one(KEYS) : `k${pick(30)}`;
    lines.push(`${key}: ${pick(6) === 0 ? `${anchor()}\n  - ${flow(1)}\n  - ${flow(1)}` : flow(0)}`);
  }
  if (pick(20) === 0) lines.push(one(["---\nb: 1", "...", "]", "\tx", "a: b: c", "- x", "%YAML 1.1"]));
  return lines.join("\n");
}

const SAME_NAME = "Two keys of a map have the same name once read";

/** Milliseconds, with room for a slow machine. */
const SOON = 10_000;

describe("parseYaml", { timeout: 30_000 }, () => {
  it("reads random documents as `yaml` does, with the same errors", () => {
    const pick = seeded(9);
    const kinds = { value: 0, alias: 0, duplicate: 0, sameName: 0, other: 0 };
    for (let i = 0; i < 6000; i += 1) {
      const source = randomDocument(pick);
      const expected = outcome(yamlsOwn, source);
      const actual = outcome(parseYaml, source);
      if (actual.includes(SAME_NAME)) {
        expect(() => yamlsOwn(source), source).not.toThrow();
        kinds.sameName += 1;
        continue;
      }
      expect(actual, source).toBe(expected);
      if (expected.includes("Map keys must be unique")) kinds.duplicate += 1;
      else if (expected.includes("alias")) kinds.alias += 1;
      else if (expected.startsWith('["')) kinds.other += 1;
      else kinds.value += 1;
    }
    // The documents are worth comparing only while each kind turns up often.
    expect(Math.min(...Object.values(kinds)), JSON.stringify(kinds)).toBeGreaterThan(100);
  });

  it.each([
    ["one anchor used 99 times", `a: &a [x]\nl: [${"*a, ".repeat(99)}]`],
    ["one anchor used 100 times", `a: &a [x]\nl: [${"*a, ".repeat(100)}]`],
    [
      "lists of lists that grow too large",
      `a: &a [x,x]\nb: &b [${"*a, ".repeat(9)}]\nc: &c [${"*b, ".repeat(9)}]\nd: [${"*c, ".repeat(9)}]`,
    ],
    ["an alias inside its own value", "a: &a [1, *a]"],
    ["an alias with no anchor", "a: *b"],
    ["an anchor written twice", "a: &a 1\nb: *a\nc: &a 2\nd: *a"],
    ["a merge key in YAML 1.1", "%YAML 1.1\n---\na: &a {x: 1, y: 2}\nb: {<<: *a, y: 3}\nc: {<<: [*a, {z: 1}], <<: *a}"],
    ["a merge key whose map has aliases", `%YAML 1.1\n---\ns: &s x\na: &a {k: [*s, *s]}\nl: [${"{<<: *a}, ".repeat(48)}]`],
    ["a merge key whose map has too many aliases", `%YAML 1.1\n---\ns: &s x\na: &a {k: [*s, *s]}\nl: [${"{<<: *a}, ".repeat(50)}]`],
    ["merge keys that repeat", `%YAML 1.1\n---\na: &a {x: 1}\nb: &b {<<: *a}\nc: [${"{<<: *b}, ".repeat(60)}]`],
    ["a key called __proto__", '__proto__: {x: 1}\n"b": 2'],
    ["the same key twice", "a: 1\nb:\n  c: 1\n  c: 2\n"],
    ["the same key twice after another error", "a: [1\nb: 1\nb: 2"],
    ["keys that are lists or maps", "? [a, b]\n: 1\n? {c: d}\n: 2\n? &k [e]\n: *k"],
    ["a set", "--- !!set\n? a\n? b\n? a\n"],
    ["several documents", "a: 1\n---\nb: 2"],
    ["several documents, the first with the same key twice", "a: 1\na: 2\n---\nb: 2"],
    ["nothing", ""],
    ["only a comment", "# hi"],
    ["a byte order mark", "\uFEFFa: 1"],
  ])("reads %s as `yaml` does", (_name, source) => {
    expect(outcome(parseYaml, source)).toBe(outcome(yamlsOwn, source));
  });

  it.each([
    ["1: a\n'1': b", 2, 1],
    ["x:\n  '': a\n  ~: b", 3, 3],
    ["true: a\n'true': b", 2, 1],
    [".nan: a\n.nan: b", 2, 1],
    ["&k key: a\n*k : b", 2, 1],
  ])("refuses %j, where `yaml` drops a value because two keys become one", (source, line, col) => {
    expect(() => parseYaml(source)).toThrow(expect.objectContaining({ code: "DUPLICATE_KEY", linePos: [{ line, col }] }));
    expect(() => parseYaml(source)).toThrow(SAME_NAME);
    // Each in a map of its own is fine.
    expect(parseYaml("- {1: a}\n- {'1': b}")).toEqual([{ 1: "a" }, { 1: "b" }]);
  });

  it("prints nothing, also for an unknown tag or a key that is a list", () => {
    const warn = vi.spyOn(process, "emitWarning");
    parseYaml("a: !secret-tag words\n? [secret]\n: 1");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // `yaml` alone needs 15 to 45 seconds for each of these.
  it.each([
    ["60,000 keys", Array.from({ length: 60_000 }, (_, i) => `k${i}: x`).join("\n")],
    [
      "a chain of 10,000 empty lists",
      `a0: &a0 []\n${Array.from({ length: 10_000 }, (_, i) => `a${i + 1}: &a${i + 1} [*a${i}]`).join("\n")}`,
    ],
    [
      "100 nested aliases beside 200,000 numbers",
      `e: &e []\na: &a [${"*e,".repeat(50)}]\nl: [${"*a,".repeat(50)}]\np: [${"0,".repeat(200_000)}]`,
    ],
    ["100,000 aliases to one empty list", `e: &e []\nl: [${"*e,".repeat(100_000)}]`],
    ["100,000 aliases in YAML 1.1", `%YAML 1.1\n---\ne: &e []\nl: [${"*e,".repeat(100_000)}]\na: &a {}\nb: {<<: *a}`],
  ])("reads %s in time that grows with the file", (_name, source) => {
    const start = performance.now();
    parseYaml(source);
    expect(performance.now() - start).toBeLessThan(SOON);
  });

  it("names the line of a repeated key among 60,000", () => {
    const keys = Array.from({ length: 60_000 }, (_, i) => `k${i}: x`).join("\n");
    const start = performance.now();
    expect(() => parseYaml(`${keys}\nk5: x`)).toThrow("Map keys must be unique at line 60001, column 1");
    expect(() => parseYaml(`${keys}\nk5: x\nb: ]`)).toThrow("Map keys must be unique at line 60001, column 1");
    expect(() => parseYaml(`a: ]\n${keys}\nk5: x`)).toThrow(/line 1,/);
    expect(() => parseYaml(`a: 1\na: 2\n---\n${keys}`)).toThrow("Map keys must be unique at line 2, column 1");
    expect(performance.now() - start).toBeLessThan(SOON);
  });

  it.each([
    ["aliases", `a: &a [${"*a, ".repeat(20_000)}]\nl: [${"*a, ".repeat(20_000)}]`],
    [
      "anchors beside keys that are lists or maps",
      `${Array.from({ length: 9000 }, (_, i) => `a${i}: &x${i} 1`).join("\n")}\n${Array.from({ length: 9000 }, (_, i) => `? [${i}]\n: 1`).join("\n")}`,
    ],
  ])("refuses a file with so many %s that `yaml` needs seconds", (what, source) => {
    const start = performance.now();
    expect(() => parseYaml(source)).toThrow(`too many ${what}`);
    expect(performance.now() - start).toBeLessThan(SOON);
  });
});
