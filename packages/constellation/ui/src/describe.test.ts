import { describe, expect, it } from "vitest";
import { type Change, type Entity, type Scope, type Workspace, entityRef, entityScope } from "../../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, dnt, rule, site, term, workspace } from "../../tests/fixtures.js";
import { describeChange, describeRule, formatTime, grantLabel, languageName, readmeFile, scopeLabel, siteName } from "./describe";

const change = (before: Entity | null, after: Entity | null): Change => {
  const subject = after ?? before;
  if (!subject) throw new Error("change needs an entity");
  return { id: "c", ref: entityRef(subject), scope: entityScope(subject), before, after, by: "inger@example.com", at: "" };
};

const voice = rule("g-voice", "voice", GLOBAL, "Be friendly.");
const ws: Workspace = workspace({ rules: [voice], terms: [term("t-de", SHARED_DE, "data center", "Rechenzentrum")] });

describe("describeChange", () => {
  it("tells new rules from overrides of a lower layer", () => {
    const fresh = describeChange(change(null, { kind: "rule", value: rule("r", "tone", BLOG, "Short.") }), ws);
    expect(fresh).toEqual({ kind: "New rule", title: "tone", diff: [{ sign: "+", text: "[tone] Short." }] });
    const override = describeChange(change(null, { kind: "rule", value: rule("b-voice", "voice", BLOG, "Plain.") }), ws);
    expect(override.kind).toBe("New override");
    const termOverride = describeChange(change(null, { kind: "term", value: term("t-b", BLOG_DE, "Data Center", "RZ") }), ws);
    expect(termOverride.kind).toBe("New override");
  });

  it("diffs edits and removals", () => {
    const edited = describeChange(
      change({ kind: "rule", value: voice }, { kind: "rule", value: { ...voice, instruction: "Be warm." } }),
      ws,
    );
    expect(edited).toEqual({
      kind: "Edited rule",
      title: "voice",
      diff: [
        { sign: "-", text: "[voice] Be friendly." },
        { sign: "+", text: "[voice] Be warm." },
      ],
    });
    expect(describeChange(change({ kind: "rule", value: voice }, null), ws).kind).toBe("Removed rule");
  });

  it("names Do not translate removals by what they do", () => {
    const removal: Entity = { kind: "dnt", value: dnt("x", BLOG, "Spectrum", { action: "remove" }) };
    expect(describeChange(change(null, removal), ws)).toMatchObject({ kind: "New removal", title: "Translate “Spectrum” here" });
    expect(describeChange(change(removal, null), ws)).toMatchObject({
      kind: "Removed removal",
      title: "Keep “Spectrum” untranslated again",
    });
  });

  it("lists only the site settings that changed", () => {
    const before = site("blog", ["de-DE"]);
    const after = { ...before, locales: ["de-DE", "ja-JP"], useShared: { ...before.useShared, dnt: false } };
    expect(describeChange(change({ kind: "site", value: before }, { kind: "site", value: after }), ws)).toEqual({
      kind: "Site setting",
      title: "blog",
      diff: [
        { sign: "-", text: "Locales: de-DE" },
        { sign: "-", text: "Shared Do not translate: on" },
        { sign: "+", text: "Locales: de-DE, ja-JP" },
        { sign: "+", text: "Shared Do not translate: off" },
      ],
    });
    expect(describeChange(change(null, { kind: "site", value: before }), ws).kind).toBe("New site");
  });
});

describe("labels", () => {
  it("names layers and grants with site names", () => {
    const sites = { blog: site("blog", ["de-DE"], { name: "Blog" }) };
    expect([GLOBAL, SHARED_DE, BLOG, BLOG_DE].map((s) => scopeLabel(s, sites))).toEqual([
      "Global",
      "Shared · de-DE",
      "Blog · all locales",
      "Blog · de-DE",
    ]);
    expect(grantLabel({ site: "*", locale: "*" }, sites)).toBe("Everything");
    expect(grantLabel({ site: "blog", locale: "*" }, sites)).toBe("Blog, every locale");
  });
});

describe("describeChange for every entity kind", () => {
  it("labels new, edited and removed Do not translate entries", () => {
    const entry = dnt("d", BLOG, "Workers");
    const matchCase = { ...entry, matchCase: true };
    expect(describeChange(change(null, { kind: "dnt", value: entry }), ws)).toEqual({
      kind: "New term",
      title: "Workers",
      diff: [{ sign: "+", text: "Workers (any case)" }],
    });
    expect(describeChange(change({ kind: "dnt", value: entry }, { kind: "dnt", value: matchCase }), ws)).toEqual({
      kind: "Edited term",
      title: "Workers",
      diff: [
        { sign: "-", text: "Workers (any case)" },
        { sign: "+", text: "Workers (match case)" },
      ],
    });
    expect(describeChange(change({ kind: "dnt", value: entry }, null), ws).kind).toBe("Removed term");
  });

  it("labels an edited removal and shows its text", () => {
    const removal = dnt("x", BLOG, "Spectrum", { action: "remove" });
    const edited = describeChange(change({ kind: "dnt", value: removal }, { kind: "dnt", value: { ...removal, matchCase: true } }), ws);
    expect(edited).toMatchObject({ kind: "Edited removal", title: "Translate “Spectrum” here" });
    expect(describeChange(change(null, { kind: "dnt", value: removal }), ws).diff).toEqual([
      { sign: "+", text: "“Spectrum” is translated here" },
    ]);
  });

  it("labels terms and shows the match-case flag", () => {
    const base = term("t", BLOG_DE, "edge", "Rand");
    expect(describeChange(change(null, { kind: "term", value: base }), ws)).toEqual({
      kind: "New term",
      title: "edge",
      diff: [{ sign: "+", text: "edge → Rand" }],
    });
    const edited = describeChange(change({ kind: "term", value: base }, { kind: "term", value: { ...base, matchCase: true } }), ws);
    expect(edited.kind).toBe("Edited term");
    expect(edited.diff).toEqual([
      { sign: "-", text: "edge → Rand" },
      { sign: "+", text: "edge → Rand (match case)" },
    ]);
    expect(describeChange(change({ kind: "term", value: base }, null), ws).kind).toBe("Removed term");
  });

  it("mentions plurals only when they differ from the default", () => {
    const entry = dnt("d", BLOG, "Worker");
    expect(describeChange(change(null, { kind: "dnt", value: { ...entry, plurals: true } }), ws).diff).toEqual([
      { sign: "+", text: "Worker (any case, plurals)" },
    ]);
    expect(describeChange(change(null, { kind: "dnt", value: { ...entry, plurals: false } }), ws).diff).toEqual([
      { sign: "+", text: "Worker (any case)" },
    ]);
    const base = term("t", BLOG_DE, "zone", "Zone", { matchCase: true, plurals: false });
    expect(describeChange(change(null, { kind: "term", value: base }), ws).diff).toEqual([
      { sign: "+", text: "zone → Zone (match case, no plurals)" },
    ]);
  });

  it("labels READMEs by file name and diffs by line", () => {
    const readme = (body: string, scope = BLOG_DE): Entity => ({ kind: "readme", value: { scope, body } });
    expect(describeChange(change(null, readme("One\nTwo")), ws)).toEqual({
      kind: "New README",
      title: "sites/blog/README.de-DE.md",
      diff: [
        { sign: "+", text: "One" },
        { sign: "+", text: "Two" },
      ],
    });
    const edited = describeChange(change(readme("One\nTwo", GLOBAL), readme("One\nThree", GLOBAL)), ws);
    expect(edited).toMatchObject({ kind: "Edited README", title: "README.md" });
    expect(edited.diff).toEqual([
      { sign: "-", text: "Two" },
      { sign: "+", text: "Three" },
    ]);
    expect(describeChange(change(readme("x", SHARED_DE), null), ws)).toMatchObject({ kind: "Removed README", title: "README.de-DE.md" });
  });

  it("labels sites: new, removed and settings", () => {
    const blog = site("blog", ["de-DE"], { name: "Blog" });
    const created = describeChange(change(null, { kind: "site", value: blog }), ws);
    expect(created).toMatchObject({ kind: "New site", title: "Blog" });
    expect(created.diff.map((l) => l.text)).toContain("Locales: de-DE");
    expect(describeChange(change({ kind: "site", value: blog }, null), ws).kind).toBe("Removed site");
    expect(describeChange(change(null, { kind: "site", value: site("x", []) }), ws).diff).toContainEqual({
      sign: "+",
      text: "Locales: none",
    });
  });

  it("falls back to the ref when a change has neither side", () => {
    expect(describeChange({ id: "c", ref: "rule:x", scope: GLOBAL, before: null, after: null, by: "", at: "" }, ws)).toEqual({
      kind: "Change",
      title: "rule:x",
      diff: [],
    });
  });

  it("includes match conditions in a rule's text", () => {
    const contains = describeChange(
      change(null, { kind: "rule", value: rule("r", "plans", BLOG, "Keep.", { send: "contains", terms: ["Pro", "Free"] }) }),
      ws,
    );
    expect(contains.diff).toEqual([{ sign: "+", text: "[plans] Keep. (when text contains Pro, Free)" }]);
    const matches = describeChange(
      change(null, { kind: "rule", value: rule("r", "nums", BLOG, "Comma.", { send: "matches", pattern: "\\d" }) }),
      ws,
    );
    expect(matches.diff).toEqual([{ sign: "+", text: "[nums] Comma. (when text matches /\\d/)" }]);
  });
});

describe("New override versus New rule", () => {
  const SHARED_JA = { site: "shared", locale: "ja-JP" };
  const kindOf = (e: Entity, workspaceView: Workspace = ws) => describeChange(change(null, e), workspaceView).kind;

  it("is an override only when a lower layer that feeds the view already has the rule", () => {
    const at = (scope: Scope, ruleId = "voice"): Entity => ({ kind: "rule", value: rule("n", ruleId, scope, "x") });
    expect(kindOf(at(BLOG))).toBe("New override");
    expect(kindOf(at(BLOG_DE))).toBe("New override");
    expect(kindOf(at(SHARED_DE))).toBe("New override");
    expect(kindOf(at(GLOBAL))).toBe("New rule");
    expect(kindOf(at(BLOG, "other"))).toBe("New rule");
    expect(kindOf(at({ site: "www", locale: "global" }))).toBe("New override");
  });

  it("ignores a rule that only exists on a higher layer or in an unrelated one", () => {
    const upper = workspace({ rules: [rule("b", "voice", BLOG_DE, "x")] });
    expect(kindOf({ kind: "rule", value: rule("n", "voice", GLOBAL, "x") }, upper)).toBe("New rule");
    expect(kindOf({ kind: "rule", value: rule("n", "voice", BLOG, "x") }, upper)).toBe("New rule");
    const otherLocale = workspace({ rules: [rule("j", "voice", SHARED_JA, "x")] });
    expect(kindOf({ kind: "rule", value: rule("n", "voice", BLOG_DE, "x") }, otherLocale)).toBe("New rule");
  });

  it("does not call an entry in the same layer an override", () => {
    const same = workspace({ rules: [rule("a", "voice", BLOG, "x")] });
    expect(kindOf({ kind: "rule", value: rule("n", "voice", BLOG, "x") }, same)).toBe("New rule");
  });

  it("matches terms by overlap, so two match-case terms in different case are not overrides", () => {
    const lower = workspace({ terms: [term("s", SHARED_DE, "API", "API", { matchCase: true })] });
    const newTerm = (source: string, matchCase: boolean): Entity => ({
      kind: "term",
      value: term("n", BLOG_DE, source, "x", { matchCase }),
    });
    expect(kindOf(newTerm("API", true), lower)).toBe("New override");
    expect(kindOf(newTerm("api", true), lower)).toBe("New term");
    expect(kindOf(newTerm("api", false), lower)).toBe("New override");
    expect(kindOf(newTerm("other", false), lower)).toBe("New term");
  });

  it("never treats Do not translate, READMEs or sites as overrides", () => {
    expect(kindOf({ kind: "dnt", value: dnt("d", BLOG, "Workers") }, workspace({ dnt: [dnt("g", GLOBAL, "Workers")] }))).toBe("New term");
    expect(kindOf({ kind: "readme", value: { scope: BLOG, body: "x" } }, workspace({ readmes: [{ scope: GLOBAL, body: "y" }] }))).toBe(
      "New README",
    );
  });
});

describe("other labels", () => {
  it("names grants for every shape", () => {
    const sites = { blog: site("blog", ["de-DE"], { name: "Blog" }) };
    expect(grantLabel({ site: "*", locale: "de-DE" }, sites)).toBe("All sites · de-DE");
    expect(grantLabel({ site: "*", locale: "global" }, sites)).toBe("All sites · all locales");
    expect(grantLabel({ site: "shared", locale: "*" }, sites)).toBe("Shared, every locale");
    expect(grantLabel({ site: "blog", locale: "de-DE" }, sites)).toBe("Blog · de-DE");
    expect(grantLabel({ site: "unknown", locale: "*" }, sites)).toBe("unknown, every locale");
  });

  it("builds README file names", () => {
    expect(readmeFile(GLOBAL)).toBe("README.md");
    expect(readmeFile(SHARED_DE)).toBe("README.de-DE.md");
    expect(readmeFile(BLOG)).toBe("sites/blog/README.md");
    expect(readmeFile(BLOG_DE)).toBe("sites/blog/README.de-DE.md");
  });

  it("describes rules and language names, and falls back for invalid tags", () => {
    expect(describeRule(rule("r", "voice", GLOBAL, "Hi"))).toBe("[voice] Hi");
    expect(languageName("de")).toBe("German");
    expect(languageName("not a tag!")).toBe("not a tag!");
    expect(siteName({}, "ghost")).toBe("ghost");
  });

  it("shows the time for today and the date for other days", () => {
    const now = new Date(2026, 11, 11, 15, 0);
    expect(formatTime(new Date(2026, 11, 11, 9, 5).toISOString(), now)).toMatch(/\d{1,2}[:.]05/);
    const sameYear = formatTime(new Date(2026, 2, 3, 9, 5).toISOString(), now);
    expect(sameYear).toMatch(/3/);
    expect(sameYear).not.toMatch(/2026/);
    expect(formatTime(new Date(2025, 2, 3, 9, 5).toISOString(), now)).toMatch(/2025/);
  });
});
