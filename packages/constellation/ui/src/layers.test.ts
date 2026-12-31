import { describe, expect, it } from "vitest";
import { type Entity, applyChanges, entityScope, scopeKey, toWorkspace } from "../../src/index.js";
import { markOf } from "../../src/marks.js";
import type { ConstellationOverview, EntriesAnswer } from "../../src/server/handler.js";
import type { LayerGlossary } from "../../src/server/overview.js";
import type { PlacedDraft } from "../../src/server/store.js";
import { at, change, inflection, project, randomFrom, term } from "../../tests/fixtures.js";
import {
  type Kept,
  type SeenItem,
  draftCount,
  glossaryOf,
  isAboutText,
  overviewWith,
  toLoad,
  withGlossary,
  withOverview,
  withSaved,
} from "./layers";

const HERE = "blog:all:ja-JP";
const THERE = "docs:all:ja-JP";
const BLOG = "blog:all:global";

const word = (id: string, translation: string, layer = at("blog", "ja-JP")): Entity => ({
  kind: "term",
  value: term(id, layer, `Word ${id}`, translation),
});
const blog = (name: string): Entity => ({ kind: "project", value: project("blog", ["ja-JP"], { name }) });

const draft = (before: Entity | null, after: Entity | null, version: string): PlacedDraft => ({
  ...change(before, after),
  by: "roberta@example.com",
  at: "2026-12-10",
  version: version.padEnd(16, "0"),
  stored: Number.parseInt(version, 16),
});

/** What the server answers for `keys` when it holds these entries and drafts. */
function answer(keys: string[], entries: Entity[], drafts: PlacedDraft[], publish = 1): LayerGlossary {
  const placed = entries.map((entity, position) => ({ position, entity }));
  const inKeys = (e: Entity | undefined): boolean => e !== undefined && keys.includes(scopeKey(entityScope(e)));
  const publishedFor = (d: PlacedDraft) => d.before ?? undefined;
  const sentDrafts = drafts.filter((d) => keys.includes(scopeKey(d.scope)) || inKeys(publishedFor(d)));
  return {
    publish,
    layers: Object.fromEntries(
      keys.map((key) => {
        const own = drafts.filter((d) => scopeKey(d.scope) === key).map((d) => d.version);
        const moved = drafts.filter((d) => scopeKey(d.scope) !== key && d.before && scopeKey(entityScope(d.before)) === key);
        return [
          key,
          { drafts: own.length, mark: markOf(own), ...(moved.length > 0 ? { moved: markOf(moved.map((d) => d.version)) } : {}) },
        ];
      }),
    ),
    entries: placed.filter((e) => inKeys(e.entity) || sentDrafts.some((d) => JSON.stringify(d.before) === JSON.stringify(e.entity))),
    drafts: sentDrafts,
    reviews: [],
    access: {},
    people: {},
  };
}

const overview = (drafts: PlacedDraft[] = [], layers: ConstellationOverview["layers"] = {}, publish = 1): ConstellationOverview =>
  ({
    me: { email: "inger@example.com" },
    workspace: toWorkspace([blog("Blog"), { kind: "project", value: project("docs", ["ja-JP"]) }]),
    drafts,
    layers,
    publish,
    sourcesWithEntries: [],
  }) as unknown as ConstellationOverview;

const translations = (kept: Kept, keys: string[], edits: SeenItem[] = []) => {
  const { workspace, drafts } = glossaryOf(kept, keys, edits);
  return applyChanges(workspace, drafts).terms.map((t) => `${t.scope.project} ${t.translation}`);
};
const start = withOverview(null, overview());

describe("which layers the server is asked for", () => {
  it("leaves out those of a project, content source or locale that neither the published nor a drafted project has", () => {
    const missing = ["gone:all:global", "blog:nope:global", "blog:all:de-DE", "shared:all:de-DE"];
    expect(toLoad(start, [HERE, BLOG, "shared:all:ja-JP", ...missing])).toEqual([HERE, BLOG, "shared:all:ja-JP"]);
  });

  it("counts what only a draft adds, and what a draft removes but is still published", () => {
    const added: Entity = { kind: "project", value: project("new", ["fr-FR"]) };
    const relocated: Entity = { kind: "project", value: project("blog", ["de-DE"]) };
    const kept = withOverview(null, overview([draft(null, added, "a1"), draft(blog("Blog"), relocated, "a2")]));
    const keys = ["new:all:fr-FR", "shared:all:fr-FR", "blog:all:de-DE", HERE];
    expect(toLoad(kept, keys)).toEqual(keys);
  });
});

describe("whether a same-text answer is about the text on screen", () => {
  const published = word("one", "いち");
  const renamed: Entity = { kind: "term", value: term("one", at("blog", "ja-JP"), "Renamed", "いち") };
  const found = (after?: Entity | null) => ({
    publish: 1,
    entries: [{ position: 0, entity: published }],
    drafts: after === undefined ? [] : [draft(published, after, "a1")],
  });

  it("is when the entry it found has that text, as drafted if there is a draft that keeps it", () => {
    expect(isAboutText(found(), "term:one", "Word one")).toBe(true);
    expect(isAboutText(found(renamed), "term:one", "Renamed")).toBe(true);
    expect(isAboutText(found(null), "term:one", "Word one")).toBe(true);
  });

  it("isn't when the text changed before or after it was asked, or the entry isn't in it", () => {
    expect(isAboutText(found(), "term:one", "Renamed")).toBe(false);
    expect(isAboutText(found(renamed), "term:one", "Word one")).toBe(false);
    expect(isAboutText(found(), "term:two", "Word one")).toBe(false);
  });
});

describe("an entry whose draft is in another layer", () => {
  const published = word("one", "いち");
  const moved = draft(published, word("one", "動", at("docs", "ja-JP")), "a1");

  it("shows once in either layer or both, wherever the draft moved it", () => {
    for (const keys of [[HERE], [THERE], [HERE, THERE]]) {
      const kept = withGlossary(start, keys, answer(keys, [published], [moved]));
      expect(translations(kept, keys), keys.join()).toEqual(["docs 動"]);
    }
  });

  it("is what the layer it's in says, when the other was loaded before it changed", () => {
    const both = withGlossary(
      withGlossary(start, [HERE], answer([HERE], [published], [moved])),
      [THERE],
      answer([THERE], [published], [moved]),
    );
    const changed = withGlossary(
      both,
      [THERE],
      answer([THERE], [published], [draft(published, word("one", "働", at("docs", "ja-JP")), "b2")]),
    );
    expect(translations(changed, [HERE, THERE])).toEqual(["docs 働"]);
    // Discarded there: the copy that came with the other layer mustn't bring it back.
    const discarded = withGlossary(both, [THERE], answer([THERE], [], []));
    expect(translations(discarded, [HERE, THERE])).toEqual(["blog いち"]);
  });

  it("changes in every kept layer when someone saves it", () => {
    const keys = [HERE, THERE];
    const kept = withGlossary(start, keys, answer(keys, [published], [moved]));
    const again = draft(published, word("one", "働", at("docs", "ja-JP")), "c3");
    const saved = withSaved(kept, {
      drafts: [again],
      gone: [],
      publish: 1,
      layers: { [THERE]: { drafts: 1, mark: markOf([again.version]) } },
      sourcesWithEntries: {},
    });
    for (const part of [[HERE], [THERE], keys]) expect(translations(saved, part), part.join()).toEqual(["docs 働"]);
    expect(toLoad(saved, keys)).toEqual([]);
  });
});

describe("edits whose save has no answer yet", () => {
  const edit = (id: string, before: Entity | null, after: Entity | null) => ({ ref: `term:${id}`, base: before, after });

  it("show an entry that was added and removed again, or moved away, as gone", () => {
    const kept = withGlossary(start, [HERE], answer([HERE], [], []));
    const added = edit("one", null, word("one", "いち"));
    const seen = (...edits: SeenItem[]) => translations(kept, [HERE], edits);
    expect(seen(added)).toEqual(["blog いち"]);
    expect(seen(added, edit("one", added.after, null))).toEqual([]);
    expect(seen(added, edit("one", added.after, word("one", "いち", at("docs", "ja-JP"))))).toEqual(["docs いち"]);
  });

  it("leave one glossary as it is among all of them, whatever people add, change, move and remove", () => {
    const layers = [at("blog", "ja-JP"), at("docs", "ja-JP")];
    const removed = { added: 0, loaded: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const random = randomFrom(seed);
      const some = () => (random(3) === 0 ? null : word("", `${random(100)}`, layers[random(2)]));
      const named = (id: string, entity: Entity | null) =>
        entity?.kind === "term" ? word(id, entity.value.translation, entity.value.scope) : null;
      const ids = ["a", "b", "c", "d"];
      const published = new Map(ids.map((id) => [id, named(id, some())]));
      const drafts = ids.flatMap((id, i) => {
        const [before, after] = [published.get(id) ?? null, named(id, some())];
        return random(2) === 0 && (before || after) ? [draft(before, after, `${i + 1}`)] : [];
      });
      const both = [HERE, THERE];
      const kept = withGlossary(
        start,
        both,
        answer(
          both,
          [...published.values()].flatMap((e) => e ?? []),
          drafts,
        ),
      );
      const edits = Array.from({ length: 1 + random(5) }, () => {
        const id = ids[random(4)] ?? "a";
        const after = named(id, some());
        if (!after) removed[published.get(id) || drafts.some((d) => d.ref === `term:${id}`) ? "loaded" : "added"]++;
        return edit(id, null, after);
      });
      const inBlog = (keys: string[]) =>
        translations(kept, keys, edits)
          .filter((t) => t.startsWith("blog"))
          .toSorted();
      expect(inBlog([HERE]), `seed ${seed}`).toEqual(inBlog(both));
    }
    expect(Math.min(removed.added, removed.loaded)).toBeGreaterThan(30);
  });
});

describe("loading a layer again", () => {
  it("replaces what was there, so removed entries and old drafts go", () => {
    const old = answer([HERE], [word("one", "いち"), word("two", "に")], [draft(null, word("three", "さん"), "a1")]);
    const kept = withGlossary(start, [HERE], old);
    expect(translations(kept, [HERE])).toEqual(["blog いち", "blog に", "blog さん"]);
    const now = withGlossary(kept, [HERE], answer([HERE], [word("two", "に")], [], 2));
    expect(translations(now, [HERE])).toEqual(["blog に"]);
  });

  it("settles that it was out of date, also when an older overview still says something else", () => {
    const stale = withOverview(withGlossary(start, [HERE], answer([HERE], [], [])), overview([], { [HERE]: { drafts: 1, mark: "1:1" } }));
    expect(toLoad(stale, [HERE])).toEqual([HERE]);
    const loaded = withGlossary(
      stale,
      [HERE],
      answer([HERE], [], [draft(null, word("x", "え"), "a1"), draft(null, word("y", "わ"), "b2")]),
    );
    expect(toLoad(loaded, [HERE])).toEqual([]);
  });
});

describe("a project, which is in the overview and in its own layer", () => {
  const old = draft(blog("Blog"), blog("Old name"), "a1");
  const renamed = draft(blog("Blog"), blog("New name"), "b2");
  const nameIn = (kept: Kept) => {
    const { workspace, drafts } = glossaryOf(kept, [BLOG]);
    const server = overviewWith(kept, []);
    return [applyChanges(workspace, drafts), applyChanges(server.workspace, server.drafts)].map((ws) => ws.projects.blog?.name);
  };

  it("is what the overview says, on every screen, when a colleague renames it between the two answers", () => {
    const before = withOverview(null, overview([old], { [BLOG]: { drafts: 1, mark: markOf([old.version]) } }));
    // The layer was read after the colleague's save, the overview before it.
    const kept = withGlossary(before, [BLOG], answer([BLOG], [blog("Blog")], [renamed]));
    expect(nameIn(kept)).toEqual(["Old name", "Old name"]);
    // The next overview brings the new name to both, and has no reason to load the layer again.
    const next = withOverview(kept, overview([renamed], { [BLOG]: { drafts: 1, mark: markOf([renamed.version]) } }));
    expect(nameIn(next)).toEqual(["New name", "New name"]);
    expect(toLoad(next, [BLOG])).toEqual([]);
  });

  it("is what a save answers, on every screen", () => {
    const kept = withGlossary(start, [BLOG], answer([BLOG], [blog("Blog")], []));
    const said: EntriesAnswer = {
      drafts: [renamed],
      gone: [],
      publish: 1,
      layers: { [BLOG]: { drafts: 1, mark: markOf([renamed.version]) } },
      sourcesWithEntries: { "blog:default": true },
    };
    const saved = withSaved(kept, said);
    expect(nameIn(saved)).toEqual(["New name", "New name"]);
    expect([toLoad(saved, [BLOG]), draftCount(saved, []), saved.overview.sourcesWithEntries]).toEqual([[], 1, ["blog:default"]]);
    const undone = withSaved(saved, {
      ...said,
      drafts: [],
      gone: [{ ref: "project:blog", published: blog("Blog") }],
      layers: { [BLOG]: { drafts: 0, mark: "0:0" } },
      sourcesWithEntries: { "blog:default": false },
    });
    expect(nameIn(undone)).toEqual(["Blog", "Blog"]);
    expect([toLoad(undone, [BLOG]), draftCount(undone, []), undone.overview.sourcesWithEntries]).toEqual([[], 0, []]);
  });
});

describe("an inflection rule, which is in the overview and in the shared layer", () => {
  const SHARED_ALL = "shared:all:global";
  const rules = (suffix: string): Entity => ({ kind: "inflection", value: inflection("en", { suffixes: [["", suffix]] }) });
  const old = draft(rules("s"), rules("es"), "a1");
  const renamed = draft(rules("s"), rules("ies"), "b2");
  const suffixOf = (ws: ReturnType<typeof applyChanges>) => ws.inflections.map((r) => r.suffixes?.[0]?.[1]);
  const seen = (kept: Kept) => {
    const { workspace, drafts } = glossaryOf(kept, [SHARED_ALL]);
    const server = overviewWith(kept, []);
    return [suffixOf(applyChanges(workspace, drafts)), suffixOf(applyChanges(server.workspace, server.drafts)), drafts.length];
  };

  it("is what the overview says, also when the layer was read after a colleague changed it again", () => {
    const before = withOverview(null, { ...overview([old], { [SHARED_ALL]: { drafts: 1, mark: markOf([old.version]) } }) });
    const kept = withGlossary(before, [SHARED_ALL], answer([SHARED_ALL], [rules("s")], [renamed]));
    expect(seen(kept)).toEqual([["es"], ["es"], 1]);
    const next = withOverview(kept, overview([renamed], { [SHARED_ALL]: { drafts: 1, mark: markOf([renamed.version]) } }));
    expect(seen(next)).toEqual([["ies"], ["ies"], 1]);
    expect(toLoad(next, [SHARED_ALL])).toEqual([]);
  });

  it("is what a save answers, and what a discard leaves, on every screen", () => {
    const kept = withGlossary(start, [SHARED_ALL], answer([SHARED_ALL], [rules("s")], []));
    const saved = withSaved(kept, {
      drafts: [renamed],
      gone: [],
      publish: 1,
      layers: { [SHARED_ALL]: { drafts: 1, mark: markOf([renamed.version]) } },
      sourcesWithEntries: {},
    });
    expect(seen(saved)).toEqual([["ies"], ["ies"], 1]);
    expect([toLoad(saved, [SHARED_ALL]), draftCount(saved, [])]).toEqual([[], 1]);
    const undone = withSaved(saved, {
      drafts: [],
      gone: [{ ref: renamed.ref, published: rules("s") }],
      publish: 1,
      layers: { [SHARED_ALL]: { drafts: 0, mark: "0:0" } },
      sourcesWithEntries: {},
    });
    expect(seen(undone)).toEqual([["s"], ["s"], 0]);
    expect([toLoad(undone, [SHARED_ALL]), draftCount(undone, [])]).toEqual([[], 0]);
  });
});

describe("the number of unpublished changes", () => {
  it("counts edits on their way: one more for a new one, the same for one that had a draft, one less for an undone one", () => {
    const published = word("one", "いち");
    const saved = draft(published, word("one", "壱"), "a1");
    const kept = withOverview(
      withGlossary(start, [HERE], answer([HERE], [published, word("two", "に")], [saved])),
      overview([], { [HERE]: { drafts: 1, mark: markOf([saved.version]) }, "shared:all:de-DE": { drafts: 4, mark: "4:0" } }),
    );
    const edit = (after: Entity | null, ref: string) => ({ ref, after, base: null });
    expect(draftCount(kept, [])).toBe(5);
    expect(draftCount(kept, [edit(word("two", "弐"), "term:two"), edit(word("new", "新"), "term:new")])).toBe(7);
    expect(draftCount(kept, [edit(word("one", "一"), "term:one")])).toBe(5);
    expect(draftCount(kept, [edit(published, "term:one")])).toBe(4);
  });
});
