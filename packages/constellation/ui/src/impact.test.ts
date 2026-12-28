import { describe, expect, it } from "vitest";
import { type Change, type Entity, type Project, type PublishGrant, deletionImpact, entityRef, entityScope } from "../../src/index.js";
import type { ConstellationState } from "../../src/server/index.js";
import { SHARED_DE, at, project, summaryOf, term, workspace } from "../../tests/fixtures.js";
import { type Draft, discardedBy, followDrafts, impactLines, proposedRemoval, publishPlan, removalTitle, whoCanPublish } from "./impact";

const DEFAULT = { id: "default", name: "Help center" };
const MOBILE = { id: "mobile", name: "Mobile app" };
const shop = (extra: Partial<Project> = {}): Project =>
  project("shop", ["de-DE", "ja-JP"], { name: "Shop", sources: [DEFAULT, MOBILE], ...extra });
const MOBILE_DE = at("shop", "de-DE", "mobile");
const t = (id: string, scope = MOBILE_DE) => term(id, scope, id, `${id}!`);

const published = workspace({
  projects: { shop: shop() },
  terms: [t("m1"), t("m2"), t("s-de", SHARED_DE), t("p-de", at("shop", "de-DE"))],
});
const ADMIN = { email: "inger@example.com", name: "Inger", grants: [], admin: true };
const ROBERTA = {
  email: "roberta@example.com",
  name: "Roberta",
  grants: [{ project: "shop", source: "*", locale: "global" }],
  admin: false,
};
const ADA = { email: "ada@example.com", name: "Ada", grants: [{ project: "shop", source: "*", locale: "*" }], admin: false };

const draftOf = (before: Entity | null, after: Entity | null, extra: Partial<Draft> = {}): Draft => {
  const subject = after ?? before;
  if (!subject) throw new Error("no subject");
  return {
    id: entityRef(subject),
    ref: entityRef(subject),
    scope: entityScope(subject),
    before,
    after,
    by: ROBERTA.email,
    at: "1",
    version: "v1",
    ...extra,
  };
};
const deleteMobile = draftOf({ kind: "project", value: shop() }, { kind: "project", value: shop({ sources: [DEFAULT] }) });
const inMobile = draftOf(null, { kind: "term", value: t("new") }, { at: "2" });
const elsewhere = draftOf(null, { kind: "term", value: t("other", at("shop", "ja-JP")) }, { at: "3" });

const request = (id: string, changes: Change[], note = "") =>
  summaryOf({
    id,
    by: ROBERTA.email,
    at: "2026-12-01T10:00:00.000Z",
    note,
    changes,
    status: "pending",
    settledBy: null,
    settledAt: null,
    comment: "",
    preview: "",
  });

const state = (extra: Partial<ConstellationState> = {}): ConstellationState => ({
  me: { ...ADMIN, grants: [{ project: "*", source: "*", locale: "*" }] },
  signIn: "external",
  workspace: published,
  drafts: [deleteMobile, inMobile, elsewhere],
  releases: [],
  people: [ADMIN, ROBERTA, ADA],
  serviceAccounts: [],
  credentials: [],
  sourceDelivery: [],
  retiredSources: [],
  reviews: [],
  requests: [],
  events: [],
  formats: [],
  models: null,
  modelPrices: { from: [], refetchable: false },
  database: null,
  modelSettings: [],
  ...extra,
});

describe("followDrafts", () => {
  const refs = (drafts: Draft[]) => drafts.map((d) => d.ref);
  const ticksOf = (...drafts: Draft[]) => new Map(drafts.map((d) => [d.ref, d]));
  const edited = { ...elsewhere, version: "v2" };

  it("keeps every tick while nothing changes", () => {
    const opened = [inMobile, elsewhere];
    const { ticked, changed, gone } = followDrafts(opened, opened, ticksOf(inMobile));
    expect([[...ticked], [...changed], gone]).toEqual([[inMobile.ref], [], []]);
  });

  it("unticks only the draft that changed, and takes a new tick for what it says now", () => {
    const opened = [inMobile, elsewhere];
    const now = [inMobile, edited];
    const before = followDrafts(now, opened, ticksOf(...opened));
    expect([[...before.ticked], [...before.changed]]).toEqual([[inMobile.ref], [elsewhere.ref]]);
    const after = followDrafts(now, opened, ticksOf(inMobile, edited));
    expect([...after.ticked]).toEqual(refs(now));
    const again = followDrafts([inMobile, { ...edited, version: "v3" }], opened, ticksOf(inMobile, edited));
    expect([[...again.ticked], [...again.changed]]).toEqual([[inMobile.ref], [elsewhere.ref]]);
  });

  it("marks a draft that arrived later, was ticked and then changed", () => {
    const { ticked, changed } = followDrafts([edited], [], ticksOf(elsewhere));
    expect([[...ticked], [...changed]]).toEqual([[], [elsewhere.ref]]);
    expect([...followDrafts([edited], [], ticksOf()).changed]).toEqual([]);
  });

  it("calls a ticked draft someone else discarded and saved again changed, not gone; a new one ticked at its own version stays ticked", () => {
    const again = followDrafts([edited, inMobile], [inMobile, elsewhere], ticksOf(elsewhere, inMobile));
    expect([[...again.ticked], [...again.changed], again.gone]).toEqual([[inMobile.ref], [elsewhere.ref], []]);
    const arrived = followDrafts([inMobile, elsewhere], [inMobile], ticksOf(elsewhere));
    expect([[...arrived.ticked], [...arrived.changed], arrived.gone]).toEqual([[elsewhere.ref], [], []]);
  });

  it("names ticked drafts that are gone, and no others", () => {
    const { ticked, changed, gone } = followDrafts([], [inMobile, elsewhere], ticksOf(elsewhere));
    expect([[...ticked], [...changed], gone]).toEqual([[], [], [elsewhere]]);
  });
});

describe("publishPlan", () => {
  it("discards drafts inside a ticked removal instead of sending them, and restores them once it's unticked", () => {
    const all = new Set([deleteMobile.ref, inMobile.ref, elsewhere.ref]);
    const plan = publishPlan(state(), all);
    expect(plan.discarded).toEqual(new Map([[inMobile.ref, "Discarded by deleting the source Shop · Mobile app"]]));
    expect(plan.chosen).toEqual([deleteMobile, elsewhere]);
    expect(plan.direct).toEqual([deleteMobile, elsewhere]);
    expect(plan.impact?.entries).toHaveLength(2);
    // The discarded draft isn't published with it, so the impact lists it as discarded.
    expect(plan.impact?.drafts).toEqual([inMobile]);

    const unticked = publishPlan(state(), new Set([inMobile.ref, elsewhere.ref]));
    expect(unticked.discarded.size).toBe(0);
    expect(unticked.chosen).toEqual([inMobile, elsewhere]);
    expect(unticked.impact).toBeNull();
  });

  it("sends a removal for approval when the publisher's grants don't cover what it deletes, keeping its drafts", () => {
    const me = { ...ROBERTA, admin: false };
    const plan = publishPlan(state({ me }), new Set([deleteMobile.ref, inMobile.ref, elsewhere.ref]));
    // Roberta can publish the project's settings, but not Mobile app's entries.
    expect(plan.direct).toEqual([]);
    expect(plan.needsApproval).toEqual([deleteMobile, elsewhere]);
    expect(plan.discarded.has(inMobile.ref)).toBe(true);
    expect(plan.impact).toBeNull();
    expect(plan.requestImpact?.removed).toEqual([{ project: "shop", source: "mobile", locale: "*" }]);
  });
});

describe("publishPlan with removals in two projects", () => {
  const www = (extra: Partial<Project> = {}): Project => project("www", ["de-DE", "fr-FR"], { name: "Website", ...extra });
  const WWW_FR = at("www", "fr-FR");
  const both = workspace({ projects: { shop: shop(), www: www() }, terms: [t("m1"), t("w1", WWW_FR)] });
  const dropFr = draftOf({ kind: "project", value: www() }, { kind: "project", value: www({ locales: ["de-DE"] }) }, { at: "4" });
  const inFr = draftOf(null, { kind: "term", value: t("new-fr", WWW_FR) }, { at: "5" });
  const plural = state({ workspace: both, drafts: [deleteMobile, dropFr, inMobile, inFr, elsewhere] });
  const refs = (list: Change[]) => list.map((c) => c.ref);

  it("discards each project's drafts by its own removal and impacts both together", () => {
    const plan = publishPlan(plural, new Set(refs(plural.drafts)));
    expect(plan.discarded).toEqual(
      new Map([
        [inMobile.ref, "Discarded by deleting the source Shop · Mobile app"],
        [inFr.ref, "Discarded by removing fr-FR from Website"],
      ]),
    );
    expect(plan.direct).toEqual([deleteMobile, dropFr, elsewhere]);
    expect(plan.impact?.removed).toEqual([
      { project: "shop", source: "mobile", locale: "*" },
      { project: "www", source: "*", locale: "fr-FR" },
    ]);
    expect(plan.impact?.drafts).toEqual([inMobile, inFr]);
  });

  it("restores only the drafts of the removal that is unticked", () => {
    const withoutShop = publishPlan(plural, new Set([dropFr.ref, inMobile.ref, inFr.ref]));
    expect([...withoutShop.discarded.keys()]).toEqual([inFr.ref]);
    expect(withoutShop.chosen).toEqual([dropFr, inMobile]);
    expect(withoutShop.impact?.removed).toEqual([{ project: "www", source: "*", locale: "fr-FR" }]);
    const none = publishPlan(plural, new Set([inMobile.ref, inFr.ref]));
    expect(none.discarded.size).toBe(0);
    expect(none.chosen).toEqual([inMobile, inFr]);
    expect(none.impact).toBeNull();
  });

  it("sends only the removal the publisher's grants don't cover for approval", () => {
    const me = {
      email: ROBERTA.email,
      name: "Roberta",
      admin: false,
      grants: [
        { project: "shop", source: "*", locale: "*" },
        { project: "www", source: "*", locale: "global" },
      ],
    };
    const plan = publishPlan({ ...plural, me }, new Set([deleteMobile.ref, dropFr.ref]));
    expect(plan.direct).toEqual([deleteMobile]);
    expect(plan.needsApproval).toEqual([dropFr]);
    expect(plan.impact?.removed).toEqual([{ project: "shop", source: "mobile", locale: "*" }]);
    expect(plan.requestImpact?.removed).toEqual([{ project: "www", source: "*", locale: "fr-FR" }]);
  });
});

describe("publishPlan with removals that close a request together", () => {
  const www = (extra: Partial<Project> = {}): Project => project("www", ["de-DE", "fr-FR"], { name: "Website", ...extra });
  const WWW_FR = at("www", "fr-FR");
  const dropFr = draftOf({ kind: "project", value: www() }, { kind: "project", value: www({ locales: ["de-DE"] }) }, { at: "4" });
  // Inside Mobile app's de-DE and www's fr-FR: only both removals together close it.
  const both = request("both", [draftOf(null, { kind: "term", value: t("a") }), draftOf(null, { kind: "term", value: t("b", WWW_FR) })]);
  const s = (grants: { project: string; source: string; locale: string }[]) =>
    state({
      me: { ...ROBERTA, grants },
      workspace: workspace({ projects: { shop: shop(), www: www() }, terms: [t("m1")] }),
      drafts: [deleteMobile, dropFr],
      requests: [both],
    });
  const ticked = new Set([deleteMobile.ref, dropFr.ref]);
  const covered = [
    { project: "shop", source: "*", locale: "*" },
    { project: "www", source: "*", locale: "global" },
  ];

  it("sends both for approval when the publisher can't change what the closed request changes", () => {
    const apart = (c: Change) => deletionImpact(s(covered), [c]);
    expect(apart(deleteMobile)?.closes).toEqual([]);
    expect(apart(dropFr)?.closes).toEqual([]);
    expect(deletionImpact(s(covered), [deleteMobile, dropFr])?.closes).toEqual([both]);
    const plan = publishPlan(s(covered), ticked);
    expect(plan.direct).toEqual([]);
    expect(plan.needsApproval).toEqual([deleteMobile, dropFr]);
    expect(plan.requestImpact?.closes).toEqual([both]);
  });

  it("publishes both directly when the publisher's grants cover the closed request too", () => {
    const plan = publishPlan(s([...covered, { project: "www", source: "*", locale: "fr-FR" }]), ticked);
    expect(plan.direct).toEqual([deleteMobile, dropFr]);
    expect(plan.needsApproval).toEqual([]);
    expect(plan.impact?.closes).toEqual([both]);
  });
});

describe("whoCanPublish", () => {
  it("names admins and people whose grants cover the removal, not those who only cover the project's settings", () => {
    const impact = deletionImpact(state(), [deleteMobile]);
    expect(whoCanPublish(state(), [deleteMobile], impact)).toEqual(["Inger (admin)", "Ada"]);
    expect(whoCanPublish(state({ people: [ROBERTA] }), [deleteMobile], impact)).toEqual([]);
  });
});

describe("impactLines", () => {
  it("leads with what blocks it, counts the rest, and lists only a few names", () => {
    const many = workspace({ projects: { shop: shop() }, terms: Array.from({ length: 12 }, (_, i) => t(`m${i}`)) });
    const blocking = request("b", [draftOf(null, { kind: "term", value: t("x") }), elsewhere], "Spring copy");
    const s = state({ workspace: many, drafts: [deleteMobile], requests: [blocking] });
    const impact = deletionImpact(s, [deleteMobile]);
    if (!impact) throw new Error("no impact");
    const [blocked, entries] = impactLines(s, [deleteMobile], impact);
    expect(blocked).toMatchObject({ tone: "danger", items: ["Roberta's request “Spring copy” from 2026-12-01"] });
    expect(blocked?.text).toMatch(/^Blocked by 1 pending request that also changes things outside it/);
    expect(entries).toMatchObject({ tone: "danger", text: "Deletes 12 published entries", more: 4 });
    expect(entries?.items).toHaveLength(8);
    expect(entries?.items[0]).toBe("m0 · Shop · Mobile app · de-DE");
  });

  it("says which pins keep serving a removed locale, which grants stop working, and what stays", () => {
    const dropDe = draftOf({ kind: "project", value: shop() }, { kind: "project", value: shop({ locales: ["ja-JP"] }) });
    const s = state({
      drafts: [dropDe],
      sourceDelivery: [{ project: "shop", source: "mobile", pin: 3, fetchedAt: null, fetchedRelease: null }],
      people: [ADMIN, { ...ADA, grants: [{ project: "shop", source: "*", locale: "de-DE" }] }],
      modelSettings: [MOBILE_DE, at("shop", "de-DE"), at("shop", "ja-JP"), SHARED_DE].map((scope, i) => ({
        scope,
        settings: { maxTokens: 1024 },
        revision: i + 1,
      })),
    });
    const impact = deletionImpact(s, [dropDe]);
    if (!impact) throw new Error("no impact");
    const lines = impactLines(s, [dropDe], impact);
    expect(lines.find((l) => l.text.includes("model settings"))?.items).toEqual([
      "Shop · Mobile app · de-DE · Max output tokens 1024",
      "Shop · de-DE · Max output tokens 1024",
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      "Deletes 3 published entries",
      "Deletes the model settings of 2 layers",
      "Shop · Mobile app stays pinned to release 3, which keeps serving de-DE until someone moves the pin",
      "1 grant covers nothing once this is published. It stays stored; a locale's grants work again if it's added back.",
      "1 shared entry for de-DE stays stored, but the editor hides it while no project uses that locale",
      "Model settings for Shared · de-DE stay stored, but apply nowhere while no project uses that locale",
      "Removing de-DE from Shop keeps release history, shared de-DE entries and other projects; adding de-DE back later starts empty.",
    ]);
  });

  it("keeps shared model settings applying to a locale content is still written in, unlike a deleted project's", () => {
    const www = project("www", ["fr-FR", "nl-NL"], { name: "Website", sourceLocale: "nl-NL" });
    const sources = [DEFAULT, { ...MOBILE, sourceLocale: "fr-FR" }];
    const dropWww = draftOf({ kind: "project", value: www }, null);
    const s = state({
      workspace: workspace({ projects: { shop: shop({ sources }), www } }),
      drafts: [dropWww],
      modelSettings: [at("shared", "fr-FR"), at("shared", "nl-NL"), at("www", "fr-FR")].map((scope, i) => ({
        scope,
        settings: { maxTokens: 1024 },
        revision: i + 1,
      })),
    });
    const impact = deletionImpact(s, [dropWww]);
    if (!impact) throw new Error("no impact");
    const lines = impactLines(s, [dropWww], impact);
    expect(lines.find((l) => l.text.startsWith("Deletes the model settings"))?.items).toEqual(["Website · fr-FR · Max output tokens 1024"]);
    expect(lines.map((l) => l.text).filter((text) => text.startsWith("Model settings for"))).toEqual([
      "Model settings for Shared · fr-FR stay stored and still apply to translations into fr-FR, because some content is written in it",
      "Model settings for Shared · nl-NL stay stored, but apply nowhere while no project uses that locale",
    ]);
    const both = state({
      ...s,
      workspace: workspace({ projects: { shop: shop({ sources: [{ ...DEFAULT, sourceLocale: "nl-NL" }, ...sources.slice(1)] }), www } }),
    });
    expect(impactLines(both, [dropWww], impact).map((l) => l.text)).toContain(
      "Model settings for Shared · fr-FR, Shared · nl-NL stay stored and still apply to translations into fr-FR, nl-NL, because some content is written in them",
    );
  });

  it.each<[string, Partial<Project>, boolean]>([
    ["written in another language", { sourceLocale: "en" }, false],
    ["a stored project with no written-in language", { sourceLocale: undefined }, false],
    ["the project is written in it from this publish on", { sourceLocale: "de-DE" }, true],
    ["only a content source is written in it", { sources: [DEFAULT, { ...MOBILE, sourceLocale: "de-DE" }] }, true],
    ["its project is, though a source overrides it", { sourceLocale: "de-DE", sources: [{ ...DEFAULT, sourceLocale: "ja-JP" }] }, true],
  ])("tells whether shared settings of a locale removed from a project still apply: %s", (_, extra, applies) => {
    const dropDe = draftOf({ kind: "project", value: shop() }, { kind: "project", value: shop({ locales: ["ja-JP"], ...extra }) });
    const s = state({ drafts: [dropDe], modelSettings: [{ scope: SHARED_DE, settings: { maxTokens: 1024 }, revision: 1 }] });
    const impact = deletionImpact(s, [dropDe]);
    if (!impact) throw new Error("no impact");
    expect(
      impactLines(s, [dropDe], impact)
        .map((l) => l.text)
        .filter((text) => text.startsWith("Model settings for")),
    ).toEqual([
      applies
        ? "Model settings for Shared · de-DE stay stored and still apply to translations into de-DE, because some content is written in it"
        : "Model settings for Shared · de-DE stay stored, but apply nowhere while no project uses that locale",
    ]);
  });

  it("says several shared locales apply nowhere in the plural", () => {
    const dropBoth = draftOf({ kind: "project", value: shop() }, { kind: "project", value: shop({ locales: [] }) });
    const s = state({
      drafts: [dropBoth],
      modelSettings: [SHARED_DE, at("shared", "ja-JP")].map((scope, i) => ({ scope, settings: { maxTokens: 1024 }, revision: i + 1 })),
    });
    const impact = deletionImpact(s, [dropBoth]);
    if (!impact) throw new Error("no impact");
    expect(
      impactLines(s, [dropBoth], impact)
        .map((l) => l.text)
        .filter((text) => text.startsWith("Model settings for")),
    ).toEqual(["Model settings for Shared · de-DE, Shared · ja-JP stay stored, but apply nowhere while no project uses those locales"]);
  });

  it("says a locale's grants work again only when the removal keeps their project and source", () => {
    const grantsLine = (after: Project | null, grants: PublishGrant[]) => {
      const change = draftOf({ kind: "project", value: shop() }, after && { kind: "project", value: after });
      const s = state({ drafts: [change], people: [ADMIN, { ...ADA, grants }] });
      const impact = deletionImpact(s, [change]);
      if (!impact) throw new Error("no impact");
      return impactLines(s, [change], impact).find((l) => l.text.includes("covers nothing"))?.text;
    };
    const mobileDe = { project: "shop", source: "mobile", locale: "de-DE" };
    const stays = "1 grant covers nothing once this is published. It stays stored.";
    expect(grantsLine(shop({ sources: [DEFAULT] }), [mobileDe])).toBe(stays);
    expect(grantsLine(null, [{ project: "shop", source: "*", locale: "de-DE" }])).toBe(stays);
    expect(grantsLine(shop({ locales: ["ja-JP"] }), [mobileDe])).toBe(
      `${stays.slice(0, -1)}; a locale's grants work again if it's added back.`,
    );
  });
});

describe("proposedRemoval", () => {
  it("is null for a change that removes nothing published, and ignores the project's own draft", () => {
    expect(proposedRemoval(state(), "shop", shop({ name: "Renamed" }))).toBeNull();
    expect(proposedRemoval(state(), "new", null)).toBeNull();
    const proposal = proposedRemoval(state(), "shop", null);
    expect(proposal?.change).toMatchObject({ ref: "project:shop", after: null });
    expect(proposal?.impact.drafts).toEqual([inMobile, elsewhere]);
  });

  it("names what it removes for titles and discarded drafts", () => {
    expect(removalTitle(published, [{ project: "shop", source: "*", locale: "*" }])).toBe("Delete the project Shop");
    expect(
      removalTitle(published, [
        { project: "shop", source: "*", locale: "de-DE" },
        { project: "shop", source: "mobile", locale: "ja-JP" },
      ]),
    ).toBe("Remove de-DE from Shop, remove ja-JP from Shop · Mobile app");
    expect(discardedBy(published, { project: "shop", source: "*", locale: "de-DE" })).toBe("Discarded by removing de-DE from Shop");
  });
});
