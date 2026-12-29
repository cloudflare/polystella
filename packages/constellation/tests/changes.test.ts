import { describe, expect, it } from "vitest";

import {
  type Change,
  type Entity,
  applyChanges,
  currentEntity,
  entityRef,
  entityScope,
  findConflicts,
  recordChange,
  scopeKey,
  toEntities,
  toWorkspace,
} from "../src/index.js";
import { BLOG_DE, GLOBAL, dnt, inflection, rule, project, term, workspace } from "./fixtures.js";

const voice = rule("g-voice", "voice", GLOBAL, "Be friendly.");
const dates = rule("g-dates", "dates", GLOBAL, "ISO dates.");
const ws = workspace({ rules: [voice, dates] });

const entity = (value: typeof voice): Entity => ({ kind: "rule", value });
const change = (before: Entity | null, after: Entity | null, id = "c1"): Change => {
  const subject = after ?? before;
  if (!subject) throw new Error("change needs an entity");
  return { id, ref: entityRef(subject), scope: entityScope(subject), before, after, by: "inger", at: "2026-12-11T10:00:00Z" };
};

describe("recordChange", () => {
  it("keeps the first before when the same entity is edited twice", () => {
    const first = change(entity(voice), entity({ ...voice, instruction: "A" }));
    const second = change(entity({ ...voice, instruction: "A" }), entity({ ...voice, instruction: "B" }), "c2");
    const pending = recordChange(recordChange([], first), second);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).toBe("c1");
    expect(pending[0]?.before).toEqual(entity(voice));
    expect(pending[0]?.after).toEqual(entity({ ...voice, instruction: "B" }));
  });

  it("drops the change when an edit is undone or a new entity is deleted again", () => {
    const edited = recordChange([], change(entity(voice), entity({ ...voice, instruction: "A" })));
    expect(recordChange(edited, change(entity({ ...voice, instruction: "A" }), entity(voice)))).toEqual([]);
    const fresh = rule("new", "new", GLOBAL, "New.");
    const created = recordChange([], change(null, entity(fresh)));
    expect(recordChange(created, change(entity(fresh), null))).toEqual([]);
  });
});

describe("applyChanges", () => {
  it("edits in place, appends creations and removes deletions", () => {
    const fresh = rule("new", "new", GLOBAL, "New.");
    const result = applyChanges(ws, [
      change(entity(voice), entity({ ...voice, instruction: "A" })),
      change(entity(dates), null, "c2"),
      change(null, entity(fresh), "c3"),
    ]);
    expect(result.rules.map((r) => [r.id, r.instruction])).toEqual([
      ["g-voice", "A"],
      ["new", "New."],
    ]);
    expect(ws.rules).toHaveLength(2);
    expect(result.projects).toEqual(ws.projects);
  });
});

describe("findConflicts", () => {
  it("finds drafts whose before no longer matches what was published", () => {
    const draft = change(entity(voice), entity({ ...voice, instruction: "A" }));
    const republished = applyChanges(ws, [change(entity(voice), entity({ ...voice, instruction: "Z" }), "other")]);
    expect(findConflicts(ws, [draft])).toEqual([]);
    expect(findConflicts(republished, [draft])).toEqual([draft]);
  });
});

describe("change sequences", () => {
  const edited = (instruction: string) => entity({ ...voice, instruction });

  it("keeps the published before through edit, delete and recreate, and drops it when the recreation matches", () => {
    let pending = recordChange([], change(entity(voice), edited("A")));
    pending = recordChange(pending, change(edited("A"), null, "c2"));
    expect(pending).toMatchObject([{ id: "c1", before: entity(voice), after: null }]);

    const recreatedDifferently = recordChange(pending, change(null, edited("B"), "c3"));
    expect(recreatedDifferently).toMatchObject([{ id: "c1", before: entity(voice), after: edited("B") }]);
    expect(recordChange(pending, change(null, entity(voice), "c3"))).toEqual([]);
  });

  it("leaves nothing pending for an entity that never existed, however it was edited", () => {
    const fresh = rule("new", "new", GLOBAL, "New.");
    let pending = recordChange([], change(null, entity(fresh)));
    pending = recordChange(pending, change(entity(fresh), entity({ ...fresh, instruction: "Newer." }), "c2"));
    expect(pending).toMatchObject([{ before: null, after: entity({ ...fresh, instruction: "Newer." }) }]);
    expect(recordChange(pending, change(entity({ ...fresh, instruction: "Newer." }), null, "c3"))).toEqual([]);
  });

  it("tracks different entities independently and keeps unrelated changes when one is undone", () => {
    const pending = recordChange(recordChange([], change(entity(voice), edited("A"))), change(entity(dates), null, "c2"));
    expect(pending.map((c) => c.ref)).toEqual(["rule:g-voice", "rule:g-dates"]);
    expect(recordChange(pending, change(edited("A"), entity(voice), "c3")).map((c) => c.ref)).toEqual(["rule:g-dates"]);
  });
});

describe("applyChanges sequences", () => {
  it("puts a deleted-then-recreated entity at the end and an overwritten one in its place", () => {
    const result = applyChanges(ws, [change(entity(voice), null, "c1"), change(null, entity(voice), "c2")]);
    expect(result.rules.map((r) => r.id)).toEqual(["g-dates", "g-voice"]);
    const overwritten = applyChanges(ws, [change(null, entity({ ...voice, instruction: "X" }))]);
    expect(overwritten.rules.map((r) => [r.id, r.instruction])).toEqual([
      ["g-voice", "X"],
      ["g-dates", "ISO dates."],
    ]);
  });

  it("ignores deleting something that isn't there and does not touch the input", () => {
    const ghost = rule("ghost", "ghost", GLOBAL, "Boo");
    const result = applyChanges(ws, [change(entity(ghost), null)]);
    expect(result).toEqual(ws);
    expect(result).not.toBe(ws);
  });

  it("applies every entity kind, keyed by id (projects) and layer (READMEs)", () => {
    const scope = { project: "blog", source: "all", locale: "global" };
    const base = workspace({ readmes: [{ scope, body: "old" }] });
    const result = applyChanges(base, [
      change({ kind: "readme", value: { scope, body: "old" } }, { kind: "readme", value: { scope, body: "new" } }),
      change(null, { kind: "readme", value: { scope: { project: "blog", source: "all", locale: "de-DE" }, body: "de" } }, "c2"),
      change(null, { kind: "project", value: project("docs", ["fr-FR"]) }, "c3"),
      change({ kind: "project", value: base.projects.www as NonNullable<typeof base.projects.www> }, null, "c4"),
      change(null, { kind: "dnt", value: dnt("d", GLOBAL, "Workers") }, "c5"),
      change(null, { kind: "term", value: term("t", BLOG_DE, "edge", "Rand") }, "c6"),
    ]);
    expect(result.readmes.map((r) => [scopeKey(r.scope), r.body])).toEqual([
      ["blog:all:global", "new"],
      ["blog:all:de-DE", "de"],
    ]);
    expect(Object.keys(result.projects)).toEqual(["blog", "docs"]);
    expect(result.dnt).toHaveLength(1);
    expect(result.terms).toHaveLength(1);
  });

  it("keeps a stored project named __proto__ like any other", () => {
    const stored: Entity = { kind: "project", value: project("__proto__", ["de-DE"]) };
    expect(toEntities(toWorkspace([stored]))).toEqual([stored]);
  });

  it("round-trips through toEntities and toWorkspace", () => {
    const full = workspace({
      rules: [voice],
      dnt: [dnt("d", GLOBAL, "Workers")],
      terms: [term("t", BLOG_DE, "edge", "Rand")],
      readmes: [{ scope: GLOBAL, body: "Hi" }],
      inflections: [inflection("pt", { words: [["ir", "vá"]] })],
    });
    expect(toWorkspace(toEntities(full))).toEqual(full);
    expect(toEntities(full).map(entityRef)).toEqual([
      "project:blog",
      "project:www",
      "rule:g-voice",
      "dnt:d",
      "term:t",
      "readme:shared:all:global",
      "inflection:pt",
    ]);
    expect(entityScope({ kind: "inflection", value: inflection("pt") })).toEqual(GLOBAL);
    expect(currentEntity(full, "term:t")).toMatchObject({ kind: "term" });
    expect(currentEntity(full, "term:missing")).toBeNull();
    expect(entityScope({ kind: "project", value: project("blog", []) })).toEqual({ project: "blog", source: "all", locale: "global" });
  });
});

describe("findConflicts after another publish", () => {
  const edited = (instruction: string) => entity({ ...voice, instruction });
  const fresh = rule("new", "new", GLOBAL, "New.");

  it("flags an edit when the entry was edited, deleted or changed since", () => {
    const draft = change(entity(voice), edited("A"));
    expect(findConflicts(applyChanges(ws, [change(entity(voice), null, "o")]), [draft])).toEqual([draft]);
    expect(findConflicts(applyChanges(ws, [change(entity(voice), edited("Z"), "o")]), [draft])).toEqual([draft]);
  });

  it("flags a creation when someone created the same entity first, and a deletion when it is already gone", () => {
    const create = change(null, entity(fresh));
    const remove = change(entity(voice), null, "c2");
    const other = applyChanges(ws, [change(null, entity({ ...fresh, instruction: "Theirs" }), "o"), change(entity(voice), null, "o2")]);
    expect(findConflicts(other, [create, remove]).map((c) => c.id)).toEqual(["c1", "c2"]);
  });

  it("returns only the stale changes and accepts a change whose before matches exactly", () => {
    const fine = change(entity(dates), null, "fine");
    const stale = change(entity(voice), edited("A"), "stale");
    const published = applyChanges(ws, [change(entity(voice), edited("Z"), "o")]);
    expect(findConflicts(published, [fine, stale])).toEqual([stale]);
    expect(findConflicts(ws, [change(null, entity(fresh))])).toEqual([]);
  });
});
