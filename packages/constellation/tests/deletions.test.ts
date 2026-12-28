import { describe, expect, it } from "vitest";

import {
  type ApprovalRequest,
  type Change,
  type ContentSource,
  type DeletionState,
  type Entity,
  type Project,
  deletionImpact,
  entityRef,
  entityScope,
  impactKey,
  previewDigest,
  projectRemovals,
  rebaseOnto,
  removalLabel,
  withoutRemoved,
} from "../src/index.js";
import { GLOBAL, SHARED_DE, at, change, project, rule, summaryOf, term, workspace } from "./fixtures.js";

const DEFAULT = { id: "default", name: "Help center" };
const SOURCES = [DEFAULT, { id: "mobile", name: "Mobile app" }];
const shop = (extra: Partial<Project> = {}): Project => project("shop", ["de-DE", "ja-JP"], { name: "Shop", sources: SOURCES, ...extra });
const SHOP_DE = at("shop", "de-DE");
const MOBILE_DE = at("shop", "de-DE", "mobile");
const MOBILE_JA = at("shop", "ja-JP", "mobile");

const entries: Entity[] = [
  { kind: "rule", value: rule("g", "g", GLOBAL, "Shared.") },
  { kind: "term", value: term("s-de", SHARED_DE, "cart", "Warenkorb") },
  { kind: "term", value: term("p-de", SHOP_DE, "basket", "Korb") },
  { kind: "term", value: term("p-ja", at("shop", "ja-JP"), "basket", "かご") },
  { kind: "rule", value: rule("p-all", "p-all", at("shop", "global"), "Shop voice.") },
  { kind: "term", value: term("m-de", MOBILE_DE, "tap", "Tippen") },
  { kind: "term", value: term("m-ja", MOBILE_JA, "tap", "タップ") },
  { kind: "term", value: term("w-de", at("www", "de-DE"), "basket", "Korb") },
];

const published = workspace({
  projects: { shop: shop(), www: project("www", ["de-DE"]) },
  rules: entries.flatMap((e) => (e.kind === "rule" ? [e.value] : [])),
  terms: entries.flatMap((e) => (e.kind === "term" ? [e.value] : [])),
});

const projectChange = (after: Project | null): Change =>
  change({ kind: "project", value: shop() }, after && { kind: "project", value: after });
const add = (after: Entity, extra: Partial<Change> = {}): Change => ({ ...change(null, after), id: entityRef(after), ...extra });
const request = (id: string, changes: Change[], extra: Partial<ApprovalRequest> = {}) =>
  summaryOf({
    id,
    by: "roberta@example.com",
    at: "2026-12-01T10:00:00.000Z",
    note: "",
    changes,
    status: "pending",
    settledBy: null,
    settledAt: null,
    comment: "",
    preview: "",
    ...extra,
  });
const state = (extra: Partial<DeletionState> = {}): DeletionState => ({
  workspace: published,
  drafts: [],
  requests: [],
  reviews: [],
  sourceDelivery: [],
  people: [],
  serviceAccounts: [],
  modelSettings: [],
  ...extra,
});
const ids = (list: Entity[]) =>
  list.map((e) => (e.kind === "readme" || e.kind === "project" || e.kind === "inflection" ? entityRef(e) : e.value.id)).sort();

describe("projectRemovals", () => {
  it("names a deleted project, deleted sources, project locales and locales one source drops", () => {
    expect(projectRemovals(shop(), undefined)).toEqual([{ project: "shop", source: "*", locale: "*" }]);
    expect(projectRemovals(shop(), shop({ sources: [DEFAULT] }))).toEqual([{ project: "shop", source: "mobile", locale: "*" }]);
    expect(projectRemovals(shop(), shop({ locales: ["ja-JP"] }))).toEqual([{ project: "shop", source: "*", locale: "de-DE" }]);
    // A source that used every project locale narrows to a list.
    const narrowed = shop({ sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }] });
    expect(projectRemovals(shop(), narrowed)).toEqual([{ project: "shop", source: "mobile", locale: "de-DE" }]);
  });

  it("removes nothing for an unpublished project, a new source or a new locale", () => {
    expect(projectRemovals(undefined, shop())).toEqual([]);
    expect(
      projectRemovals(shop(), shop({ locales: ["de-DE", "ja-JP", "fr-FR"], sources: [...SOURCES, { id: "docs", name: "Docs" }] })),
    ).toEqual([]);
    expect(projectRemovals(shop(), shop({ name: "Renamed" }))).toEqual([]);
  });

  it("names a locale the project drops and one a source drops separately, and ignores what is added in the same change", () => {
    const three = (extra: Partial<Project> = {}) => shop({ locales: ["de-DE", "ja-JP", "fr-FR"], ...extra });
    const after = three({ locales: ["de-DE", "ja-JP"], sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }] });
    expect(projectRemovals(three(), after)).toEqual([
      { project: "shop", source: "*", locale: "fr-FR" },
      { project: "shop", source: "mobile", locale: "de-DE" },
    ]);
    // A source's own list that also lost a locale the project dropped is covered by the project's removal.
    const listed = three({ sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["de-DE", "ja-JP"] }] });
    expect(
      projectRemovals(listed, shop({ locales: ["ja-JP"], sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }] })),
    ).toEqual([
      { project: "shop", source: "*", locale: "de-DE" },
      { project: "shop", source: "*", locale: "fr-FR" },
    ]);
    // Swapping one locale for another, a new source and a source's list widening back remove only the loss.
    expect(
      projectRemovals(
        listed,
        three({
          locales: ["ja-JP", "fr-FR", "es-ES"],
          sources: [DEFAULT, { id: "mobile", name: "Mobile app" }, { id: "docs", name: "Docs", locales: ["es-ES"] }],
        }),
      ),
    ).toEqual([{ project: "shop", source: "*", locale: "de-DE" }]);
    expect(projectRemovals(listed, three({ sources: [DEFAULT, { id: "mobile", name: "Mobile app" }] }))).toEqual([]);
  });

  it("labels each removal for people", () => {
    expect(removalLabel(published, { project: "shop", source: "*", locale: "*" })).toBe("the project Shop");
    expect(removalLabel(published, { project: "shop", source: "mobile", locale: "*" })).toBe("the source Shop · Mobile app");
    expect(removalLabel(published, { project: "shop", source: "*", locale: "de-DE" })).toBe("de-DE from Shop");
    expect(removalLabel(published, { project: "shop", source: "mobile", locale: "de-DE" })).toBe("de-DE from Shop · Mobile app");
  });
});

describe("deletionImpact", () => {
  it("is null when nothing published is removed", () => {
    expect(deletionImpact(state(), [projectChange(shop({ name: "Renamed" }))])).toBeNull();
    expect(deletionImpact(state(), [add({ kind: "rule", value: rule("x", "x", SHOP_DE, "x") })])).toBeNull();
  });

  it("removes a locale from every layer of the project, but only one source's own when that source drops it", () => {
    const wide = deletionImpact(state(), [projectChange(shop({ locales: ["ja-JP"] }))]);
    expect(ids(wide?.entries ?? [])).toEqual(["m-de", "p-de"]);
    const narrowed = shop({ sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }] });
    const one = deletionImpact(state(), [projectChange(narrowed)]);
    expect(ids(one?.entries ?? [])).toEqual(["m-de"]);
  });

  it("removes every layer of a deleted project, and never shared or other projects' entries", () => {
    const impact = deletionImpact(state(), [projectChange(null)]);
    expect(ids(impact?.entries ?? [])).toEqual(["m-de", "m-ja", "p-all", "p-de", "p-ja"]);
    expect(impact?.requires.map((s) => `${s.project}:${s.source}:${s.locale}`).sort()).toEqual([
      "shop:all:de-DE",
      "shop:all:global",
      "shop:all:ja-JP",
      "shop:mobile:de-DE",
      "shop:mobile:ja-JP",
    ]);
  });

  it("closes a request entirely inside, and is blocked by one spanning a removed and a kept language", () => {
    const de = add({ kind: "term", value: term("n-de", SHOP_DE, "new", "Neu") });
    const ja = add({ kind: "term", value: term("n-ja", at("shop", "ja-JP"), "new", "新") });
    const inside = request("inside", [de]);
    const spanning = request("spanning", [de, ja]);
    const elsewhere = request("elsewhere", [ja]);
    const settled = request("settled", [de], { status: "withdrawn" });
    const impact = deletionImpact(state({ requests: [inside, spanning, elsewhere, settled] }), [
      projectChange(shop({ locales: ["ja-JP"] })),
    ]);
    expect(impact?.closes.map((r) => r.id)).toEqual(["inside"]);
    expect(impact?.blocks.map((r) => r.id)).toEqual(["spanning"]);
    // Closing a request needs grants for what it asked, like sending it back.
    expect(impact?.requires).toContainEqual(SHOP_DE);
    // The request being approved is never one that blocks or is closed.
    expect(deletionImpact(state({ requests: [spanning] }), [projectChange(shop({ locales: ["ja-JP"] }))], "spanning")?.blocks).toEqual([]);
  });

  it("lists drafts that touch the removed scope, but not the changes being published", () => {
    const deletion = { ...projectChange(null), at: "1" };
    const inShop = add({ kind: "rule", value: rule("d", "d", MOBILE_JA, "x") }, { at: "2" });
    const inWww = add({ kind: "rule", value: rule("w", "w", at("www", "de-DE"), "x") }, { at: "3" });
    const impact = deletionImpact(state({ drafts: [deletion, inShop, inWww] }), [deletion]);
    expect(impact?.drafts).toEqual([inShop]);
    // A newer draft of the entry a request publishes, saved in the same millisecond, is still another draft.
    const newer = { ...deletion, id: "newer" };
    expect(deletionImpact(state({ drafts: [newer] }), [deletion])?.drafts).toEqual([newer]);
  });

  it("lists grants lying entirely inside the removal, never admins' or wider ones, and pins it drops or leaves serving", () => {
    const people = [
      {
        email: "a@example.com",
        name: "A",
        grants: [
          { project: "shop", source: "mobile", locale: "*" },
          { project: "shop", source: "*", locale: "*" },
        ],
      },
      { email: "admin@example.com", name: "Admin", admin: true, grants: [{ project: "shop", source: "mobile", locale: "*" }] },
    ];
    const serviceAccounts = [
      {
        id: "ci",
        name: "CI",
        disabled: false,
        grants: [{ project: "shop", source: "mobile", locale: "*", permissions: ["glossary:read" as const] }],
      },
    ];
    const sourceDelivery = [
      { project: "shop", source: "mobile", pin: 2, fetchedAt: null, fetchedRelease: null },
      { project: "shop", source: "default", pin: 1, fetchedAt: null, fetchedRelease: null },
      { project: "www", source: "default", pin: null, fetchedAt: "2026-12-01", fetchedRelease: 1 },
    ];
    const deleteMobile = projectChange(shop({ sources: [DEFAULT] }));
    const impact = deletionImpact(state({ people, serviceAccounts, sourceDelivery }), [deleteMobile]);
    expect(impact?.grants).toEqual([
      { holder: "a@example.com", grant: { project: "shop", source: "mobile", locale: "*" } },
      { holder: "service-account:ci", grant: serviceAccounts[0]?.grants[0] },
    ]);
    expect(impact?.pins).toEqual([{ project: "shop", source: "mobile", pin: 2, gone: true, locales: [] }]);

    const dropDe = deletionImpact(
      state({
        people: [{ ...people[0], email: "b@example.com", name: "B", grants: [{ project: "shop", source: "*", locale: "de-DE" }] }],
        sourceDelivery,
      }),
      [projectChange(shop({ locales: ["ja-JP"] }))],
    );
    expect(dropDe?.grants.map((g) => g.grant)).toEqual([{ project: "shop", source: "*", locale: "de-DE" }]);
    expect(dropDe?.pins).toEqual([
      { project: "shop", source: "mobile", pin: 2, gone: false, locales: ["de-DE"] },
      { project: "shop", source: "default", pin: 1, gone: false, locales: ["de-DE"] },
    ]);
  });

  it("lists pins with every locale they keep serving when the project and one source both drop locales", () => {
    const three = shop({ locales: ["de-DE", "ja-JP", "fr-FR"] });
    const dropped = shop({ locales: ["de-DE", "ja-JP"], sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }] });
    const sourceDelivery = [
      { project: "shop", source: "mobile", pin: 2, fetchedAt: null, fetchedRelease: null },
      { project: "shop", source: "default", pin: 1, fetchedAt: null, fetchedRelease: null },
    ];
    const ws = workspace({ projects: { shop: three } });
    const impact = deletionImpact(state({ workspace: ws, sourceDelivery }), [
      { ...projectChange(dropped), before: { kind: "project", value: three } },
    ]);
    expect(impact?.removed).toEqual([
      { project: "shop", source: "*", locale: "fr-FR" },
      { project: "shop", source: "mobile", locale: "de-DE" },
    ]);
    expect(impact?.pins).toEqual([
      { project: "shop", source: "mobile", pin: 2, gone: false, locales: ["de-DE", "fr-FR"] },
      { project: "shop", source: "default", pin: 1, gone: false, locales: ["fr-FR"] },
    ]);
  });

  it("lists review flags on the removed entries", () => {
    const reviews = [
      { ref: "term:m-de", reason: "changed" as const, at: "1" },
      { ref: "term:p-ja", reason: "changed" as const, at: "1" },
    ];
    const impact = deletionImpact(state({ reviews }), [projectChange(shop({ locales: ["ja-JP"] }))]);
    expect(impact?.reviews.map((f) => f.ref)).toEqual(["term:m-de"]);
  });
});

describe("previewDigest with a removal", () => {
  it("stays the glossary digest without one, and moves when what the removal discards moves", async () => {
    const rename = [projectChange(shop({ name: "Renamed" }))];
    expect(await previewDigest(published, rename, null)).toBe(await previewDigest(published, rename));
    const deletion = [projectChange(null)];
    const before = await previewDigest(published, deletion, deletionImpact(state(), deletion));
    const late = add({ kind: "rule", value: rule("late", "late", MOBILE_JA, "x") }, { at: "9" });
    const after = await previewDigest(published, deletion, deletionImpact(state({ drafts: [late] }), deletion));
    expect(after).not.toBe(before);
    expect(before).not.toBe(await previewDigest(published, deletion));
  });
});

describe("the digest of a removal", () => {
  it("is the same however the same state and inputs are ordered", async () => {
    const late = add({ kind: "rule", value: rule("late", "late", MOBILE_JA, "x") }, { at: "9" });
    const other = add({ kind: "rule", value: rule("other", "other", MOBILE_DE, "x") }, { at: "8" });
    const [a, b] = [
      request("a", [add({ kind: "term", value: term("n1", SHOP_DE, "n", "n") })]),
      request("b", [add({ kind: "term", value: term("n2", MOBILE_DE, "n", "n") })]),
    ];
    const reviews = [
      { ref: "term:m-de", reason: "changed" as const, at: "1" },
      { ref: "term:p-de", reason: "changed" as const, at: "2" },
    ];
    const people = [
      { email: "a@example.com", name: "A", grants: [{ project: "shop", source: "*", locale: "de-DE" }] },
      { email: "b@example.com", name: "B", grants: [{ project: "shop", source: "mobile", locale: "de-DE" }] },
    ];
    const sourceDelivery = [
      { project: "shop", source: "mobile", pin: 2, fetchedAt: null, fetchedRelease: null },
      { project: "shop", source: "default", pin: 1, fetchedAt: null, fetchedRelease: null },
    ];
    const reversedWorkspace = workspace({
      projects: { www: project("www", ["de-DE"]), shop: shop() },
      rules: [...published.rules].reverse(),
      terms: [...published.terms].reverse(),
    });
    const changes = [projectChange(shop({ locales: ["ja-JP"] }))];
    const forward = state({ drafts: [late, other], requests: [a, b], reviews, people, sourceDelivery });
    const reversed = state({
      workspace: reversedWorkspace,
      drafts: [other, late],
      requests: [b, a],
      reviews: [...reviews].reverse(),
      people: [...people].reverse(),
      sourceDelivery: [...sourceDelivery].reverse(),
    });
    const [x, y] = [deletionImpact(forward, changes), deletionImpact(reversed, changes)];
    if (!x || !y) throw new Error("no impact");
    expect(x.closes).toHaveLength(2);
    expect(impactKey(y)).toEqual(impactKey(x));
    expect(await previewDigest(published, changes, y)).toBe(await previewDigest(published, changes, x));
  });
});

describe("rebasing a project draft onto an approved removal", () => {
  const approve = (after: Project | null) => projectChange(after);
  const renamed = (extra: Partial<Project> = {}): Change => ({ ...projectChange(shop({ name: "Shop 2", ...extra })), at: "later" });

  it("drops a locale the approval removes, from the project and each source's own list, and keeps the rest", () => {
    const listed = [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["de-DE", "ja-JP"] }];
    const approved = approve(shop({ locales: ["ja-JP"], sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }] }));
    const rebased = rebaseOnto(renamed({ sources: listed }), approved);
    expect(rebased.before).toEqual(approved.after);
    expect(rebased.after).toEqual({
      kind: "project",
      value: shop({ name: "Shop 2", locales: ["ja-JP"], sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }] }),
    });
    expect(rebased.at).toBe("later");
  });

  it("drops a source the approval deletes, and a locale only one source drops", () => {
    const deleted = rebaseOnto(renamed(), approve(shop({ sources: [DEFAULT] })));
    expect(deleted.after).toEqual({ kind: "project", value: shop({ name: "Shop 2", sources: [DEFAULT] }) });
    const narrowed = [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }];
    expect(rebaseOnto(renamed(), approve(shop({ sources: narrowed }))).after).toEqual({
      kind: "project",
      value: shop({ name: "Shop 2", sources: narrowed }),
    });
  });

  it("leaves nothing when the draft only did what the approval did, or the approval deletes the project", () => {
    const same = rebaseOnto({ ...projectChange(shop({ locales: ["ja-JP"] })), at: "later" }, approve(shop({ locales: ["ja-JP"] })));
    expect(same.before).toEqual(same.after);
    expect(rebaseOnto(renamed(), approve(null)).after).toBeNull();
  });

  it("takes the approved list for a source whose own list would empty", () => {
    const onlyDe = [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["de-DE"] }];
    const approvedSources = [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }];
    const kept = withoutRemoved(
      shop({ sources: onlyDe }),
      [{ project: "shop", source: "*", locale: "de-DE" }],
      shop({ locales: ["ja-JP"], sources: approvedSources }),
    );
    expect(kept?.sources[1]).toEqual({ id: "mobile", name: "Mobile app", locales: ["ja-JP"] });
  });

  it("never takes an approved locale the rebased project no longer has", () => {
    // Published: the project uses de, ja and fr, mobile ja and fr. The approval drops fr; the newer draft drops ja.
    const published = project("shop", ["de-DE", "ja-JP", "fr-FR"], {
      sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP", "fr-FR"] }],
    });
    const approved = {
      ...published,
      locales: ["de-DE", "ja-JP"],
      sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }],
    };
    const newer = {
      ...published,
      locales: ["de-DE", "fr-FR"],
      sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["fr-FR"] }],
    };
    const kept = withoutRemoved(newer, projectRemovals(published, approved), approved);
    expect(kept?.locales).toEqual(["de-DE"]);
    expect(kept?.sources[1]?.locales).toBeUndefined();
  });

  it("inherits the project's locales when a source's own list would empty and the approval has none for it", () => {
    const onlyDe = shop({ sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["de-DE"] }] });
    const kept = withoutRemoved(onlyDe, [{ project: "shop", source: "*", locale: "de-DE" }], shop({ locales: ["ja-JP"] }));
    expect(kept).toEqual(shop({ locales: ["ja-JP"] }));
    expect(kept?.sources[1]?.locales).toBeUndefined();
  });

  it("keeps a source's content settings, in the order a saved project has them, so a draft that ends where it started is no change", () => {
    const settings: Partial<ContentSource> = { sourceLocale: "fr-FR", format: "json", fields: ["title"] };
    const published = shop({ sources: [DEFAULT, { id: "mobile", name: "Mobile app", ...settings }] });
    // Mobile drops ja-JP, so its list is spelled out; the draft undid nothing and left its list unset.
    const narrowed = shop({ sources: [DEFAULT, { id: "mobile", name: "Mobile app", locales: ["de-DE"], ...settings }] });
    const rebased = rebaseOnto({ ...projectChange(published), at: "later" }, projectChange(narrowed));
    expect(JSON.stringify(rebased.after)).toBe(JSON.stringify(rebased.before));
    expect(withoutRemoved(published, [{ project: "shop", source: "mobile", locale: "ja-JP" }], undefined)?.sources[1]).toEqual({
      id: "mobile",
      name: "Mobile app",
      locales: ["de-DE"],
      ...settings,
    });
  });

  it("returns null once the project goes, however else its sources narrow, and leaves other projects' removals alone", () => {
    const narrowing = [
      { project: "shop", source: "mobile", locale: "de-DE" },
      { project: "shop", source: "*", locale: "*" },
    ];
    expect(withoutRemoved(shop(), narrowing, undefined)).toBeNull();
    expect(withoutRemoved(shop(), [{ project: "www", source: "*", locale: "*" }], undefined)).toEqual(shop());
    expect(withoutRemoved(shop(), [], undefined)).toEqual(shop());
  });

  it("spells out a source's list when it narrows, and drops a source with its locale removals", () => {
    const narrowed = withoutRemoved(shop(), [{ project: "shop", source: "mobile", locale: "de-DE" }], undefined);
    expect(narrowed?.sources).toEqual([DEFAULT, { id: "mobile", name: "Mobile app", locales: ["ja-JP"] }]);
    const both = withoutRemoved(
      shop(),
      [
        { project: "shop", source: "mobile", locale: "*" },
        { project: "shop", source: "*", locale: "ja-JP" },
      ],
      undefined,
    );
    expect(both).toEqual(shop({ locales: ["de-DE"], sources: [DEFAULT] }));
  });

  it("only rebases other entities' drafts onto the approved entity", () => {
    const edit = add({ kind: "rule", value: rule("p-all", "p-all", at("shop", "global"), "New.") });
    const approved = change(null, { kind: "rule", value: rule("p-all", "p-all", at("shop", "global"), "Approved.") });
    expect(rebaseOnto(edit, approved)).toEqual({ ...edit, before: approved.after });
    expect(entityScope(approved.after ?? edit.after ?? { kind: "project", value: shop() })).toEqual(at("shop", "global"));
  });
});
