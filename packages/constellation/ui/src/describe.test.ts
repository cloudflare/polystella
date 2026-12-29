import { describe, expect, it } from "vitest";
import {
  ALL_SOURCES,
  type Change,
  type Credential,
  type DntEntry,
  type Entity,
  type Permission,
  type Scope,
  type ServiceAccount,
  type Workspace,
  entityRef,
  entityScope,
} from "../../src/index.js";
import { BLOG, BLOG_DE, GLOBAL, SHARED_DE, dnt, inflection, marker, rule, project, term, workspace } from "../../tests/fixtures.js";
import {
  databaseText,
  describeChange,
  describeRule,
  differingFlags,
  entryStateAction,
  formatTime,
  grantLabel,
  languageName,
  markerFor,
  offText,
  otherText,
  readmeFile,
  refHere,
  scopeLabel,
  projectName,
  sourceLocalesText,
} from "./describe";
import {
  bundleReaders,
  credentialNote,
  credentialStatus,
  draftsIn,
  entriesIn,
  expiryOf,
  readTokenAccount,
  showsSources,
  sourceIdError,
  trimSources,
  usesLocale,
} from "./sources";

const change = (before: Entity | null, after: Entity | null): Change => {
  const subject = after ?? before;
  if (!subject) throw new Error("change needs an entity");
  return { id: "c", ref: entityRef(subject), scope: entityScope(subject), before, after, by: "inger@example.com", at: "" };
};

const voice = rule("g-voice", "voice", GLOBAL, "Be friendly.");
const ws: Workspace = workspace({ rules: [voice], terms: [term("t-de", SHARED_DE, "data center", "Rechenzentrum")] });

describe("describeChange", () => {
  it("lists each inflection rule that changed, under the language's name", () => {
    const before = inflection("en", { words: [["child", "children"]] });
    const after = inflection("en", {
      suffixes: [
        ["", "s"],
        ["y", "ies"],
      ],
      words: [
        ["child", "children"],
        ["man", "men"],
      ],
    });
    expect(describeChange(change(null, { kind: "inflection", value: before }), ws)).toEqual({
      kind: "New inflection rules",
      title: "English",
      diff: [{ sign: "+", text: "Whole-word rule: child, children" }],
    });
    // Removing rules that replaced the built-in suffixes brings those back.
    const replaced = inflection("en", { suffixes: [["", "s"]] });
    expect(describeChange(change({ kind: "inflection", value: replaced }, null), ws).diff).toEqual([
      { sign: "+", text: "Suffix rule: add es" },
      { sign: "+", text: "Suffix rule: y → ies" },
    ]);
    expect(describeChange(change({ kind: "inflection", value: before }, { kind: "inflection", value: after }), ws).diff).toEqual([
      { sign: "-", text: "Suffix rule: add es" },
      { sign: "+", text: "Whole-word rule: man, men" },
    ]);
    // A language without built-in rules shows only the lists it sets.
    expect(describeChange(change(null, { kind: "inflection", value: inflection("pt", { words: [["mão", "mãos"]] }) }), ws).diff).toEqual([
      { sign: "+", text: "Whole-word rule: mão, mãos" },
    ]);
  });

  it("lists the content settings of each source that changed, one line per setting and field", () => {
    const guides = { id: "guides", name: "Guides" };
    const saved = (settings: object) =>
      ({
        kind: "project",
        value: project("blog", ["de-DE"], {
          sources: [
            { id: "default", name: "Help" },
            { ...guides, ...settings },
          ],
        }),
      }) as const;
    const diff = (before: object, after: object) =>
      describeChange(change(saved(before), saved(after)), ws).diff.map((l) => `${l.sign} ${l.text}`);
    expect(diff({}, { sourceLocale: "fr-FR", format: "json", fields: ["title", "products.*.name"] })).toEqual([
      "+ Source guides, source locale: fr-FR",
      "+ Source guides, format: JSON document",
      "+ Source guides, field: title",
      "+ Source guides, field: products.*.name",
    ]);
    expect(diff({ format: "json", fields: ["title", "body"] }, { format: "json", fields: ["title", "**"] })).toEqual([
      "- Source guides, field: body",
      "+ Source guides, field: **",
    ]);
    expect(diff({ format: "markdown" }, { format: "markdown", fields: ["title"] })).toEqual(["+ Source guides, front matter field: title"]);
    expect(diff({ format: "catalog" }, { format: "catalog", messageSyntax: "icu" })).toEqual([
      "+ Source guides, message syntax: ICU, like {name}",
    ]);
  });

  it("tells new rules from overrides of a lower layer", () => {
    const fresh = describeChange(change(null, { kind: "rule", value: rule("r", "tone", BLOG, "Short.") }), ws);
    expect(fresh).toEqual({ kind: "New rule", title: "tone", diff: [{ sign: "+", text: "[tone] Short." }] });
    const override = describeChange(change(null, { kind: "rule", value: rule("b-voice", "voice", BLOG, "Plain.") }), ws);
    expect(override.kind).toBe("New override");
    const termOverride = describeChange(
      change(null, { kind: "term", value: term("t-b", BLOG_DE, "Data Center", "RZ", { ignoreCase: true }) }),
      ws,
    );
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

  it("names markers by what they turn on or off, and rule markers by the rule's name", () => {
    const off: Entity = { kind: "marker", value: marker("x", BLOG, "dnt", "Spectrum", "off") };
    expect(describeChange(change(null, off), ws)).toEqual({
      kind: "Turned off",
      title: "Do not translate: Spectrum",
      diff: [{ sign: "+", text: "Turned off here" }],
    });
    expect(describeChange(change(off, null), ws)).toMatchObject({ kind: "Reset", diff: [{ sign: "-", text: "Turned off here" }] });
    const on: Entity = { kind: "marker", value: marker("y", BLOG, "rules", "voice", "on") };
    expect(describeChange(change(null, on), ws)).toMatchObject({ kind: "Turned on", title: "Rule: voice" });
    const gone: Entity = { kind: "marker", value: marker("z", BLOG, "rules", "deleted-rule", "off") };
    expect(describeChange(change(null, gone), ws).title).toBe("Rule: deleted-rule");
  });

  it("names a marked rule by the nearest version the marker's layer sees, whatever another project calls its own", () => {
    const named = (id: string, scope: Scope, category: string) => rule(id, "voice", scope, "Be friendly.", { category });
    const elsewhere = named("w-voice", { ...BLOG, project: "www" }, "Voice at www");
    const off: Entity = { kind: "marker", value: marker("x", BLOG_DE, "rules", "voice", "off") };
    const titleWith = (...rules: Workspace["rules"]) => describeChange(change(null, off), { ...ws, rules }).title;
    expect(titleWith(elsewhere, named("g-voice", GLOBAL, "Voice"))).toBe("Rule: Voice");
    expect(titleWith(elsewhere, named("g-voice", GLOBAL, "Voice"), named("b-voice", BLOG, "Voice at blog"))).toBe("Rule: Voice at blog");
    expect(titleWith(elsewhere)).toBe("Rule: voice");
  });

  it("lists only the project settings that changed", () => {
    const before = project("blog", ["de-DE"]);
    const after = { ...before, locales: ["de-DE", "ja-JP"], useShared: { ...before.useShared, dnt: false } };
    expect(describeChange(change({ kind: "project", value: before }, { kind: "project", value: after }), ws)).toEqual({
      kind: "Project setting",
      title: "blog",
      diff: [
        { sign: "-", text: "Locales: de-DE" },
        { sign: "-", text: "Shared Do not translate: on" },
        { sign: "+", text: "Locales: de-DE, ja-JP" },
        { sign: "+", text: "Shared Do not translate: off" },
      ],
    });
    expect(describeChange(change(null, { kind: "project", value: before }), ws).kind).toBe("New project");
  });
});

describe("labels", () => {
  it("names layers and grants with project names", () => {
    const projects = { blog: project("blog", ["de-DE"], { name: "Blog" }) };
    expect([GLOBAL, SHARED_DE, BLOG, BLOG_DE].map((s) => scopeLabel(s, projects))).toEqual([
      "Global",
      "Shared · de-DE",
      "Blog · all locales",
      "Blog · de-DE",
    ]);
    expect(grantLabel({ project: "*", source: "*", locale: "*" }, projects)).toBe("Everything");
    expect(grantLabel({ project: "blog", source: "*", locale: "*" }, projects)).toBe("Blog, every locale");
  });

  it("names source layers, their README files and their locales", () => {
    const sources = [
      { id: "default", name: "Help center" },
      { id: "mobile", name: "Mobile app", locales: ["de-DE"] },
    ];
    const projects = { blog: project("blog", ["de-DE", "ja-JP"], { name: "Blog", sources }) };
    const MOBILE_DE = { project: "blog", source: "mobile", locale: "de-DE" };
    const MOBILE = { ...MOBILE_DE, locale: "global" };
    expect([MOBILE_DE, MOBILE, { ...MOBILE, source: "gone" }].map((s) => scopeLabel(s, projects))).toEqual([
      "Blog · Mobile app · de-DE",
      "Blog · Mobile app · all locales",
      "Blog · gone · all locales",
    ]);
    expect([MOBILE_DE, MOBILE, BLOG_DE, GLOBAL].map(readmeFile)).toEqual([
      "projects/blog/sources/mobile/README.de-DE.md",
      "projects/blog/sources/mobile/README.md",
      "projects/blog/README.de-DE.md",
      "README.md",
    ]);
    expect([...sources, { id: "none", name: "None", locales: [] }].map(sourceLocalesText)).toEqual([
      "all project locales",
      "de-DE",
      "no locales",
    ]);
  });
});

describe("content source helpers", () => {
  const sources = [
    { id: "default", name: "Default" },
    { id: "mobile", name: "Mobile", locales: ["de-DE", "ja-JP"] },
  ];
  const blog = project("blog", ["de-DE", "ja-JP"], { sources });

  it("refuses ids that are malformed, reserved, taken or retired", () => {
    expect(sourceIdError("", blog, [])).toBeUndefined();
    expect(sourceIdError("help-center_2", blog, [])).toBeUndefined();
    expect(sourceIdError("a b", blog, [])).toMatch(/letters, digits/);
    expect(sourceIdError("all", blog, [])).toMatch(/reserved/);
    expect(sourceIdError("mobile", blog, [])).toMatch(/already exists/);
    expect(sourceIdError("old", blog, ["old"])).toMatch(/can't be used again/);
  });

  it("keeps chosen source locales within the project's, leaving sources that use all of them alone", () => {
    expect(trimSources(sources, ["ja-JP"])).toEqual([
      { id: "default", name: "Default" },
      { id: "mobile", name: "Mobile", locales: ["ja-JP"] },
    ]);
  });

  it("counts every kind of entry in one source of one project", () => {
    const MOBILE = { project: "blog", source: "mobile", locale: "global" };
    const ws = workspace({
      rules: [rule("r", "r", MOBILE, "x"), rule("b", "b", BLOG, "x")],
      dnt: [dnt("d", { ...MOBILE, locale: "de-DE" }, "Basket")],
      terms: [
        term("t", { ...MOBILE, locale: "de-DE" }, "basket", "Korb"),
        term("w", { ...MOBILE, project: "www", locale: "de-DE" }, "a", "b"),
      ],
      readmes: [{ scope: MOBILE, body: "Notes" }],
      markers: [marker("m", MOBILE, "rules", "voice", "off")],
    });
    expect(entriesIn(ws, "blog", "mobile")).toBe(5);
    expect(entriesIn(ws, "blog", "default")).toBe(0);
    const pending = [
      change(null, { kind: "rule", value: rule("r", "r", MOBILE, "x") }),
      change(null, { kind: "rule", value: rule("b", "b", BLOG, "x") }),
    ];
    expect(draftsIn(pending, "blog", "mobile")).toBe(1);
  });

  it("offers the Source picker with several sources, or while a lone source's layers hold entries", () => {
    const alone = project("blog", ["de-DE"]);
    expect(showsSources(workspace({}), blog)).toBe(true);
    expect(showsSources(workspace({}), alone)).toBe(false);
    const DEFAULT_DE = { project: "blog", source: "default", locale: "de-DE" };
    expect(showsSources(workspace({ rules: [rule("r", "r", DEFAULT_DE, "x")] }), alone)).toBe(true);
    expect(showsSources(workspace({ rules: [rule("r", "r", BLOG_DE, "x")] }), alone)).toBe(false);
    // A marker left in a lone source's layer must stay reachable, so it can be reset.
    expect(showsSources(workspace({ markers: [marker("m", DEFAULT_DE, "dnt", "Acme", "off")] }), alone)).toBe(true);
  });

  it("offers the Source picker for a lone source in another language, where inherited entries can only be turned on in its layers", () => {
    const alone = (sourceLocale?: string) =>
      project("blog", ["de-DE"], { sourceLocale: "en-GB", sources: [{ id: "default", name: "Help", sourceLocale }] });
    expect([undefined, "en-GB", "en-US", "fr-FR"].map((own) => showsSources(workspace({}), alone(own)))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("tells whether a source, or any source, publishes a locale", () => {
    const narrowed = {
      ...blog,
      sources: [
        { id: "default", name: "Default", locales: ["ja-JP"] },
        { id: "mobile", name: "Mobile" },
      ],
    };
    expect(usesLocale(narrowed, "default", "ja-JP")).toBe(true);
    expect(usesLocale(narrowed, "default", "de-DE")).toBe(false);
    expect(usesLocale(narrowed, "mobile", "de-DE")).toBe(true);
    expect(usesLocale(narrowed, ALL_SOURCES, "de-DE")).toBe(true);
    expect(usesLocale(narrowed, "ghost", "de-DE")).toBe(false);
  });

  it("makes a read token for one source that only downloads that source's bundle", () => {
    expect(readTokenAccount(blog, "default")).toEqual({
      name: "blog · Default read token",
      grants: [{ project: "blog", source: "default", locale: "*", permissions: ["glossary:read"] }],
    });
    expect(readTokenAccount(project("www", ["de-DE"]), "default").name).toBe("www read token");
    const mobile = readTokenAccount(blog, "mobile");
    expect(mobile.name).toBe("blog · Mobile read token");
    const account = { id: "m", ...mobile, disabled: false };
    expect(bundleReaders([account], "blog", "mobile", [])).toEqual([account]);
    expect(bundleReaders([account], "blog", "default", [])).toEqual([]);
    const long = readTokenAccount({ ...blog, name: "B".repeat(200) }, "mobile").name;
    expect(long).toHaveLength(200);
    expect(long.endsWith("B read token")).toBe(true);
  });

  it("lists only enabled accounts whose glossary:read covers the bundle", () => {
    const account = (id: string, permissions: Permission[], disabled = false, source = "*"): ServiceAccount => ({
      id,
      name: id,
      grants: [{ project: "blog", source, locale: "*", permissions }],
      disabled,
    });
    const accounts = [
      account("reader", ["glossary:read"]),
      account("translator", ["translate"]),
      account("off", ["glossary:read"], true),
      account("gone", ["glossary:read"], false, "mobile"),
    ];
    expect(bundleReaders(accounts, "blog", "default", []).map((a) => a.id)).toEqual(["reader"]);
    expect(bundleReaders(accounts, "blog", "mobile", [{ project: "blog", source: "mobile" }]).map((a) => a.id)).toEqual(["reader"]);
    expect(bundleReaders(accounts, "www", "default", [])).toEqual([]);
  });
});

describe("describeChange for every entity kind", () => {
  it("labels new, edited and removed Do not translate entries", () => {
    const entry = dnt("d", BLOG, "Workers");
    const ignoresCase = { ...entry, ignoreCase: true };
    expect(describeChange(change(null, { kind: "dnt", value: entry }), ws)).toEqual({
      kind: "New term",
      title: "Workers",
      diff: [{ sign: "+", text: "Workers" }],
    });
    expect(describeChange(change({ kind: "dnt", value: entry }, { kind: "dnt", value: ignoresCase }), ws)).toEqual({
      kind: "Edited term",
      title: "Workers",
      diff: [
        { sign: "-", text: "Workers" },
        { sign: "+", text: "Workers (ignore capitalisation)" },
      ],
    });
    expect(describeChange(change({ kind: "dnt", value: entry }, null), ws).kind).toBe("Removed term");
  });

  it("tells what a row can do in the open layer, and builds the marker for it", () => {
    const g = rule("g", "voice", GLOBAL, "Be friendly.");
    expect(entryStateAction({ entry: g, markers: [] }, GLOBAL)).toBeNull();
    expect(entryStateAction({ entry: g, markers: [] }, BLOG)).toEqual({ kind: "off" });
    expect(entryStateAction({ entry: g, markers: [], offBy: "useShared" }, BLOG)).toEqual({ kind: "on" });
    const lower = marker("m", BLOG, "rules", "voice", "off");
    expect(entryStateAction({ entry: g, markers: [lower], offBy: lower }, BLOG_DE)).toEqual({ kind: "on" });
    expect(entryStateAction({ entry: g, markers: [lower], offBy: lower }, BLOG)).toEqual({ kind: "reset", marker: lower });
    expect(markerFor("id", "rules", g, BLOG, "off")).toEqual(marker("id", BLOG, "rules", "voice", "off"));
    const d = dnt("d", GLOBAL, "Workers", { ignoreCase: true });
    expect(markerFor("id", "dnt", d, BLOG, "on")).toEqual(marker("id", BLOG, "dnt", "Workers", "on", { ignoreCase: true }));
    const exact = dnt("e", GLOBAL, "Workers");
    expect(markerFor("id", "dnt", exact, BLOG, "on")).toEqual(marker("id", BLOG, "dnt", "Workers", "on"));
    expect(offText("useShared", ws.projects)).toBe("Off: this project doesn't use the shared list");
    expect(offText("sourceLocale", ws.projects)).toBe("Off: written for the project's source locale");
    expect(offText(lower, ws.projects)).toBe("Turned off in blog · all locales");
    expect(refHere("rule", { entry: g, markers: [lower] }, GLOBAL)).toBe("rule:g");
    expect(refHere("rule", { entry: g, markers: [lower] }, BLOG)).toBe("marker:m");
    expect(refHere("rule", { entry: g, markers: [lower] }, BLOG_DE)).toBeUndefined();
  });

  it("labels terms and shows the ignore-capitalisation flag", () => {
    const base = term("t", BLOG_DE, "edge", "Rand");
    expect(describeChange(change(null, { kind: "term", value: base }), ws)).toEqual({
      kind: "New term",
      title: "edge",
      diff: [{ sign: "+", text: "edge → Rand" }],
    });
    const edited = describeChange(change({ kind: "term", value: base }, { kind: "term", value: { ...base, ignoreCase: true } }), ws);
    expect(edited.kind).toBe("Edited term");
    expect(edited.diff).toEqual([
      { sign: "-", text: "edge → Rand" },
      { sign: "+", text: "edge → Rand (ignore capitalisation)" },
    ]);
    expect(describeChange(change({ kind: "term", value: base }, null), ws).kind).toBe("Removed term");
  });

  it("mentions only the flags that differ from the defaults, and every translation", () => {
    const entry = dnt("d", BLOG, "Worker");
    const lines = (flags: Partial<DntEntry>) => describeChange(change(null, { kind: "dnt", value: { ...entry, ...flags } }), ws).diff;
    expect(lines({ inflections: true })).toEqual([{ sign: "+", text: "Worker (other forms)" }]);
    expect(lines({ inflections: false, ignoreCase: false })).toEqual([{ sign: "+", text: "Worker" }]);
    // warnOnly follows inflections, so only a value that differs from that is worth mentioning.
    expect(lines({ inflections: true, warnOnly: true })).toEqual([{ sign: "+", text: "Worker (other forms)" }]);
    expect(lines({ inflections: true, warnOnly: false })).toEqual([{ sign: "+", text: "Worker (other forms, retries)" }]);
    expect(lines({ warnOnly: true })).toEqual([{ sign: "+", text: "Worker (warn only)" }]);
    const base = term("t", BLOG_DE, "zone", "Zone", { ignoreCase: true, otherTranslations: ["Gebiet", "Zone"] });
    expect(describeChange(change(null, { kind: "term", value: base }), ws).diff).toEqual([
      { sign: "+", text: "zone → Zone / Gebiet (ignore capitalisation)" },
    ]);
  });

  it("labels READMEs by file name and diffs by line", () => {
    const readme = (body: string, scope = BLOG_DE): Entity => ({ kind: "readme", value: { scope, body } });
    expect(describeChange(change(null, readme("One\nTwo")), ws)).toEqual({
      kind: "New README",
      title: "projects/blog/README.de-DE.md",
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

  it("labels projects: new, removed and settings", () => {
    const blog = project("blog", ["de-DE"], { name: "Blog" });
    const created = describeChange(change(null, { kind: "project", value: blog }), ws);
    expect(created).toMatchObject({ kind: "New project", title: "Blog" });
    expect(created.diff.map((l) => l.text)).toContain("Locales: de-DE");
    expect(describeChange(change({ kind: "project", value: blog }, null), ws).kind).toBe("Removed project");
    expect(describeChange(change(null, { kind: "project", value: project("x", []) }), ws).diff).toContainEqual({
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
  const SHARED_JA = { project: "shared", source: "all", locale: "ja-JP" };
  const kindOf = (e: Entity, workspaceView: Workspace = ws) => describeChange(change(null, e), workspaceView).kind;

  it("is an override only when a lower layer that feeds the view already has the rule", () => {
    const at = (scope: Scope, ruleId = "voice"): Entity => ({ kind: "rule", value: rule("n", ruleId, scope, "x") });
    expect(kindOf(at(BLOG))).toBe("New override");
    expect(kindOf(at(BLOG_DE))).toBe("New override");
    expect(kindOf(at(SHARED_DE))).toBe("New override");
    expect(kindOf(at(GLOBAL))).toBe("New rule");
    expect(kindOf(at(BLOG, "other"))).toBe("New rule");
    expect(kindOf(at({ project: "www", source: "all", locale: "global" }))).toBe("New override");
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

  it("matches terms by overlap, so two exact-case terms in different case are not overrides", () => {
    const lower = workspace({ terms: [term("s", SHARED_DE, "API", "API")] });
    const newTerm = (source: string, ignoreCase: boolean): Entity => ({
      kind: "term",
      value: term("n", BLOG_DE, source, "x", { ignoreCase }),
    });
    expect(kindOf(newTerm("API", false), lower)).toBe("New override");
    expect(kindOf(newTerm("api", false), lower)).toBe("New term");
    expect(kindOf(newTerm("api", true), lower)).toBe("New override");
    expect(kindOf(newTerm("other", true), lower)).toBe("New term");
  });

  it("never treats Do not translate, READMEs or projects as overrides", () => {
    expect(kindOf({ kind: "dnt", value: dnt("d", BLOG, "Workers") }, workspace({ dnt: [dnt("g", GLOBAL, "Workers")] }))).toBe("New term");
    expect(kindOf({ kind: "readme", value: { scope: BLOG, body: "x" } }, workspace({ readmes: [{ scope: GLOBAL, body: "y" }] }))).toBe(
      "New README",
    );
  });
});

describe("other labels", () => {
  it("names grants for every shape", () => {
    const projects = { blog: project("blog", ["de-DE"], { name: "Blog" }) };
    expect(grantLabel({ project: "*", source: "*", locale: "de-DE" }, projects)).toBe("All projects · de-DE");
    expect(grantLabel({ project: "*", source: "*", locale: "global" }, projects)).toBe("All projects · all locales");
    expect(grantLabel({ project: "shared", source: "*", locale: "*" }, projects)).toBe("Shared, every locale");
    expect(grantLabel({ project: "blog", source: "*", locale: "de-DE" }, projects)).toBe("Blog · de-DE");
    expect(grantLabel({ project: "unknown", source: "*", locale: "*" }, projects)).toBe("unknown, every locale");
    const sources = [
      { id: "default", name: "Help center" },
      { id: "mobile", name: "Mobile app" },
    ];
    const withSources = { blog: project("blog", ["de-DE"], { name: "Blog", sources }) };
    expect(grantLabel({ project: "blog", source: "mobile", locale: "*" }, withSources)).toBe("Blog · Mobile app, every locale");
    expect(grantLabel({ project: "blog", source: "mobile", locale: "de-DE" }, withSources)).toBe("Blog · Mobile app · de-DE");
    expect(grantLabel({ project: "blog", source: "mobile", locale: "global" }, withSources)).toBe("Blog · Mobile app · all locales");
    expect(grantLabel({ project: "blog", source: "gone", locale: "*" }, withSources)).toBe("Blog · gone, every locale");
    // Stored grants without a valid source cover nothing, so they never read like a wildcard.
    const legacy = (g: object) => g as Parameters<typeof grantLabel>[0];
    expect(grantLabel(legacy({ project: "*", locale: "*" }), withSources)).toBe("All projects · no valid source");
    expect(grantLabel(legacy({ project: "blog", locale: "*" }), withSources)).toBe("Blog · no valid source");
    expect(grantLabel({ project: "shared", source: "all", locale: "*" }, withSources)).toBe("Shared · no valid source");
  });

  it("builds README file names", () => {
    expect(readmeFile(GLOBAL)).toBe("README.md");
    expect(readmeFile(SHARED_DE)).toBe("README.de-DE.md");
    expect(readmeFile(BLOG)).toBe("projects/blog/README.md");
    expect(readmeFile(BLOG_DE)).toBe("projects/blog/README.de-DE.md");
  });

  it("describes rules and language names, and falls back for invalid tags", () => {
    expect(describeRule(rule("r", "voice", GLOBAL, "Hi"))).toBe("[voice] Hi");
    expect(languageName("de")).toBe("German");
    expect(languageName("not a tag!")).toBe("not a tag!");
    expect(projectName({}, "ghost")).toBe("ghost");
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

describe("service account credentials", () => {
  const key: Credential = {
    id: "k",
    account: "a",
    kind: "key",
    name: "CI 2027",
    subject: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    createdBy: "inger@example.com",
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };
  const identity: Credential = { ...key, id: "i", kind: "identity", name: "Deploy", subject: "abc.access" };
  const NOW = "2026-06-01T00:00:00.000Z";

  it("tells active, expired and revoked apart, revoked first", () => {
    expect(credentialStatus(key, NOW)).toBe("active");
    expect(credentialStatus({ ...key, expiresAt: "2026-07-01T00:00:00.000Z" }, NOW)).toBe("active");
    expect(credentialStatus({ ...key, expiresAt: NOW }, NOW)).toBe("expired");
    expect(credentialStatus({ ...key, expiresAt: "2026-05-01T00:00:00.000Z", revokedAt: "2026-04-01T00:00:00.000Z" }, NOW)).toBe("revoked");
  });

  it("notes which key or identity an event came through, and nothing for people or unknown ids", () => {
    expect(credentialNote([key, identity], "k")).toBe("With the key “CI 2027”");
    expect(credentialNote([key, identity], "i")).toBe("As the linked identity “Deploy”");
    expect(credentialNote([key, identity], null)).toBeNull();
    expect(credentialNote([key], "gone")).toBeNull();
  });

  it("turns a picked day into the end of that local day, and no day into no expiry", () => {
    expect(expiryOf("")).toBeUndefined();
    const end = new Date(expiryOf("2027-03-14") ?? "");
    expect([end.getFullYear(), end.getMonth(), end.getDate(), end.getHours(), end.getMinutes()]).toEqual([2027, 2, 14, 23, 59]);
  });
});

describe("differingFlags", () => {
  const labels = (flags: Parameters<typeof differingFlags>[0]) => differingFlags(flags).map((f) => f.flag);

  it("lists nothing for the defaults", () => {
    expect(differingFlags({})).toEqual([]);
    expect(differingFlags({ ignoreCase: false, inflections: false, warnOnly: false })).toEqual([]);
  });

  it("lists each switch that is on", () => {
    expect(labels({ ignoreCase: true })).toEqual(["ignoreCase"]);
    expect(labels({ ignoreCase: true, inflections: true })).toEqual(["ignoreCase", "inflections"]);
  });

  it("treats warn only as a difference only when it departs from what other forms implies", () => {
    expect(labels({ inflections: true })).toEqual(["inflections"]);
    expect(labels({ inflections: true, warnOnly: true })).toEqual(["inflections"]);
    expect(differingFlags({ inflections: true, warnOnly: false }).map((f) => f.text)).toEqual(["other forms", "retries"]);
    expect(differingFlags({ warnOnly: true }).map((f) => f.label)).toEqual(["Warns instead of retrying"]);
  });
});

describe("databaseText", () => {
  it("names the size and the maximum, and never 0 MB", () => {
    const text = (usedBytes: number, maxBytes: number | null = null) => databaseText({ usedBytes, maxBytes });
    expect(text(415_240_000, 500_000_000)).toBe("415.2 MB of 500 MB");
    expect(text(8_400_000_000, 10_000_000_000)).toBe("8.4 GB of 10 GB");
    expect(text(620_000_000, 500_000_000)).toBe("620 MB of 500 MB");
    expect(text(12_000_000)).toBe("12 MB");
    expect(text(4096)).toBe("0.1 MB");
    expect(text(999_949_999)).toBe("999.9 MB");
    expect(text(999_950_000)).toBe("1 GB");
    expect(text(1_000_000_000, 1_000_000)).toBe("1 GB of 1 MB");
  });
});

describe("otherText", () => {
  const server = {
    me: { email: "inger@example.com", name: "Inger", grants: [], admin: true },
    people: [{ email: "roberta@example.com", name: "Roberta", grants: [], admin: false }],
    serviceAccounts: [],
  };
  const text = { kind: "rule" as const, value: rule("a", "a", GLOBAL, "Theirs.") };
  const now = (by: string, after: Entity | null) => ({
    drafts: [{ id: "d", ref: "rule:a", scope: GLOBAL, before: null, after, by, at: "", version: "v" }],
    gone: [],
  });

  it("names a colleague, and says another tab instead of your own name", () => {
    expect(otherText(server, "rule:a", now("roberta@example.com", text))).toEqual({ who: "Roberta changed this.", text });
    expect(otherText(server, "rule:a", now("roberta@example.com", null))).toEqual({ who: "Roberta deleted this.", text: null });
    expect(otherText(server, "rule:a", now("inger@example.com", text)).who).toBe("You changed this in another tab.");
    expect(otherText(server, "rule:a", now("inger@example.com", null)).who).toBe("You deleted this in another tab.");
  });

  it("says so when the draft is gone, with what's published on the other side", () => {
    expect(otherText(server, "rule:a", { drafts: [], gone: [{ ref: "rule:a", published: text }] })).toEqual({
      who: "It has no draft any more. This is what's published.",
      text,
    });
    expect(otherText(server, "rule:a", { drafts: [], gone: [{ ref: "rule:a", published: null }] }).text).toBeNull();
  });
});
