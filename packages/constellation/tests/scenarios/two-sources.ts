// Web APIs only: tests/two-sources.test.ts runs this scenario on the source with SQLite, and tests/workerd/two-sources.test.ts
// on the built package with D1 and R2. Both drive Constellation through createConstellation and HTTP requests only, with a
// fake model behind the translation API.
import type { Glossary, GlossaryInflectionRules, translateSegments } from "@cloudflare/polystella-core";
import { beforeAll, describe, expect, it } from "vitest";

import type * as Model from "../../src/index.js";
import type { ApprovalRequest, Entity, Project, Release } from "../../src/index.js";
import type {
  Constellation,
  ConstellationState,
  SignedInUser,
  SnapshotStore,
  SqlDatabase,
  createConstellation,
} from "../../src/server/index.js";
import { TRANSLATION_STATUS } from "../../src/server/handler.js";
import { asSeenNow, previewing, readingEverything } from "../fixtures.js";

export interface LoadedBundle {
  glossaries: Map<string, Glossary>;
  inflectionRules: GlossaryInflectionRules | undefined;
}

/** What differs between the runtimes: where the data lives, and how a host reads a bundle and hashes a glossary. */
export interface ScenarioHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
  model: Pick<typeof Model, "deletionImpact" | "previewChanges" | "previewDigest" | "resolveModelSettings" | "sourceLabel">;
  translateSegments: typeof translateSegments;
  /** Reads a fetched bundle body the way PolyStella's glossary loader does. */
  loadBundle(body: string, locales: string[]): Promise<LoadedBundle>;
  /** Core's glossary hash; stands for the glossary's content where node:crypto isn't there. */
  fingerprint(glossary: Glossary): string;
}

interface Answer {
  status: number;
  body: Record<string, unknown> & { error?: string };
}

interface Bundle extends LoadedBundle {
  release: number;
}

interface Usage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  complete: boolean;
  estimatedCostUsd?: number;
}

interface Translated {
  usage: Usage;
  results: Record<
    string,
    { status: string; content?: unknown; modelsUsed: string[]; errors: { code: string }[]; warnings: unknown[]; usage: Usage }
  >;
}

const ORIGIN = "https://constellation.test";
const ADMIN: SignedInUser = { email: "inger@example.com", name: "Inger" };
// Roberta has no grants, so everything she changes needs a publisher's approval.
const EDITOR: SignedInUser = { email: "roberta@example.com", name: "Roberta" };
const MOBILE_EDITOR: SignedInUser = { email: "mia@example.com", name: "Mia" };

const LOCALES = ["fr-FR", "pt-PT"];
const MODELS = {
  available: [{ id: "model-a", price: { inputPerMillion: 1, outputPerMillion: 2 } }, { id: "model-b" }, { id: "model-c" }],
};
const BOOKSHOP: Project = {
  id: "bookshop",
  name: "Bookshop",
  locales: LOCALES,
  sourceLocale: "en-GB",
  useShared: { rules: true, dnt: true, terms: true },
  sources: [
    { id: "default", name: "Help center" },
    { id: "mobile", name: "Mobile app" },
  ],
};

const scope = (project: string, locale = "global", source = "all") => ({ project, source, locale });
const SHARED = (locale = "global") => scope("shared", locale);
const PROJECT = (locale = "global") => scope("bookshop", locale);
const MOBILE = (locale = "global") => scope("bookshop", locale, "mobile");
const HELP = (locale = "global") => scope("bookshop", locale, "default");

type Scope = ReturnType<typeof scope>;
const rule = (id: string, ruleId: string, where: Scope, category: string, instruction: string): Entity => ({
  kind: "rule",
  value: { id, ruleId, scope: where, category, instruction, send: "always", terms: [], pattern: "" },
});
const term = (id: string, where: Scope, source: string, translation: string, flags: { inflections?: boolean } = {}): Entity => ({
  kind: "term",
  value: { id, scope: where, source, translation, ...flags },
});
const dnt = (id: string, where: Scope, text: string): Entity => ({ kind: "dnt", value: { id, scope: where, term: text } });
const marker = (id: string, where: Scope, list: "rules" | "dnt", key: string, state: "on" | "off"): Entity => ({
  kind: "marker",
  value: { id, scope: where, list, key, state },
});

const BASKET_TEXT = "Add this to the Basket";
/** The help center's wording of `BASKET_TEXT` in French, which mobile's override refuses. */
const PANIER_REPLY = "Ajoutez ceci au Panier";
/** A fake model's translation: the text, marked, with the preferred translations that its prompt asks for. */
const follow = (text: string, system: string): string =>
  [...system.matchAll(/^- (.+) -> (.+)$/gm)].reduce(
    (out, [, source = "", translation = ""]) => out.replaceAll(source, translation),
    `Traduit : ${text}`,
  );
const returnsRule = (instruction: string): Entity => rule("g-returns", "returns", SHARED(), "Returns", instruction);
const shippingRule = (instruction: string): Entity => rule("g-shipping", "shipping", SHARED(), "Shipping", instruction);

/** Every instruction per category, so a rule that should have been replaced shows up beside the one that won. */
const instructions = (glossary: Glossary): Record<string, string[]> => {
  const byCategory: Record<string, string[]> = {};
  for (const { category, instruction } of glossary.styleRules) (byCategory[category] ??= []).push(instruction);
  return byCategory;
};
const dntTerms = (glossary: Glossary): string[] =>
  glossary.doNotTranslate.map((entry) => (typeof entry === "string" ? entry : entry.term)).sort();

export function defineTwoSourcesScenario(host: ScenarioHost, runtime: string): void {
  let app: Constellation;
  let signedIn: SignedInUser | null = ADMIN;
  let helpKey = "";
  let mobileAccount = "";
  let mobileKey = "";
  let translateKey = "";
  /** The calls of the last translation request. */
  let sent: { model: string; system: string; prompt: string }[] = [];
  let say = follow;
  /** What earlier steps saw, so later ones can say what stayed the same. */
  const seen: Record<string, Bundle> = {};
  /** The project as last saved, so an edit to one setting keeps the others. */
  let saved: Project = BOOKSHOP;
  const project = (extra: Partial<Project> = {}): Entity => ({ kind: "project", value: { ...saved, ...extra } });

  async function send(by: SignedInUser | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    signedIn = by;
    const response = await app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
        body: body === undefined ? null : JSON.stringify(body),
      }),
    );
    return { status: response.status, text: await response.text() };
  }

  async function call(by: SignedInUser, method: string, path: string, body?: unknown): Promise<Answer> {
    const { status, text } = await send(by, method, path, body);
    return { status, body: JSON.parse(text) as Answer["body"] };
  }

  const ok = (answer: Answer): ConstellationState => {
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer.body as unknown as ConstellationState;
  };
  const state = async () => ok(await call(ADMIN, "GET", "/api/state"));
  const draft = async (by: SignedInUser, ...entities: Entity[]) => {
    const items = entities.map((after) => ({ after }));
    ok(await call(by, "POST", "/api/drafts", await asSeenNow({ items }, state)));
    for (const entity of entities) if (entity.kind === "project" && entity.value.id === BOOKSHOP.id) saved = entity.value;
    return state();
  };
  const removeDraft = async (by: SignedInUser, ref: string) => {
    ok(await call(by, "POST", "/api/drafts", await asSeenNow({ items: [{ ref, after: null }] }, state)));
    return state();
  };

  /** What the approval sends to confirm what it showed. */
  async function digestOf(changes: ApprovalRequest["changes"]): Promise<string> {
    const current = await state();
    return host.model.previewDigest(current.workspace, changes, host.model.deletionImpact(current, changes));
  }
  async function publish(by: SignedInUser, refs?: string[]): Promise<Answer> {
    const drafts = (await state()).drafts.filter((d) => refs?.includes(d.ref) ?? true);
    return call(by, "POST", "/api/publish", { drafts, note: "" });
  }
  const publishAll = async (by: SignedInUser = ADMIN) => ok(await publish(by));

  const releasesOf = (current: ConstellationState, source: string): Array<[number, string[], string[]]> =>
    current.releases.filter((r) => r.project === "bookshop" && r.source === source).map((r: Release) => [r.number, r.locales, r.dropped]);

  async function fetchBundle(source: string, key: string, release?: number) {
    const path = `/glossaries/bookshop/${source}${release === undefined ? "" : `@${release}`}.json`;
    return send(null, "GET", path, undefined, { authorization: `Bearer ${key}` });
  }
  async function bundle(source: string, key: string, release?: number): Promise<Bundle> {
    const { status, text } = await fetchBundle(source, key, release);
    expect(status, text).toBe(200);
    return { release: (JSON.parse(text) as { release: number }).release, ...(await host.loadBundle(text, LOCALES)) };
  }
  const helpCenter = (release?: number) => bundle("default", helpKey, release);
  const mobile = (release?: number) => bundle("mobile", mobileKey, release);
  const glossaryOf = (b: Bundle, locale: string): Glossary => {
    const glossary = b.glossaries.get(locale);
    if (!glossary) throw new Error(`the bundle has no glossary for ${locale}`);
    return glossary;
  };
  const fingerprintOf = (b: Bundle, locale: string) => host.fingerprint(glossaryOf(b, locale));

  /** Runs PolyStella's translation with a fake provider that answers `reply`; says whether its output check accepted it. */
  async function translate(b: Bundle, locale: string, text: string, reply: string) {
    const prompts: string[] = [];
    try {
      await host.translateSegments({
        translator: {
          modelId: "fake-model",
          translate: async (system) => {
            prompts.push(system);
            return `@@s@@\n${reply}`;
          },
        },
        segments: [{ id: "s", text }],
        glossary: glossaryOf(b, locale),
        sourceLocale: "en-GB",
        targetLocale: locale,
        ...(b.inflectionRules ? { inflectionRules: b.inflectionRules } : {}),
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("missed glossary entries")) throw error;
      return { prompt: prompts[0] ?? "", accepted: false };
    }
    return { prompt: prompts[0] ?? "", accepted: true };
  }

  /** A request to the translation API. The fake model answers every text with `reply`, or else does what its prompt says. */
  async function requestTranslation(body: object, reply?: string) {
    sent = [];
    say = reply === undefined ? follow : () => reply;
    const { status, text } = await send(null, "POST", "/api/v1/translate", body, { authorization: `Bearer ${translateKey}` });
    return { status, answer: JSON.parse(text) as Translated };
  }

  async function createAccount(name: string, source: string, permissions: string[], project = "bookshop") {
    const grants = [{ project, source, locale: "*", permissions }];
    const created = await call(ADMIN, "POST", "/api/service-accounts", { name, grants, key: { name: "First key" } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const body = created.body as unknown as { id: string; key: { id: string; secret: string } };
    return { id: body.id, secret: body.key.secret };
  }

  beforeAll(async () => {
    const { db, snapshots } = host.storage();
    app = readingEverything(previewing(host.createConstellation))({
      db,
      snapshots,
      identity: async () => signedIn,
      admins: [ADMIN.email],
      models: MODELS,
      translator: (model) => ({
        modelId: model,
        async translate(system, prompt, _signal, onResponse) {
          sent.push({ model, system, prompt });
          onResponse?.({ inputTokens: 100, outputTokens: 10 });
          const parts = prompt.split(/^@@([^@\n]+)@@$/m).slice(1);
          return parts.flatMap((id, i) => (i % 2 === 0 ? [`@@${id}@@\n${say((parts[i + 1] ?? "").trim(), system)}\n`] : [])).join("\n");
        },
      }),
    });
  });

  describe(`one bookshop project with two content sources ${runtime}`, () => {
    it("starts with a release for each source, in both languages", async () => {
      await draft(
        ADMIN,
        project(),
        term("g-basket-fr", SHARED("fr-FR"), "Basket", "Panier"),
        term("g-basket-pt", SHARED("pt-PT"), "Basket", "Cesto"),
        dnt("g-bookshop", SHARED(), "Bookshop"),
        dnt("g-isbn", SHARED(), "ISBN"),
        returnsRule("Mention the 14-day returns policy."),
        shippingRule("Say shipping is free over 30 euros."),
      );
      const current = await publishAll();
      expect(releasesOf(current, "default")).toEqual([[1, LOCALES, []]]);
      expect(releasesOf(current, "mobile")).toEqual([[1, LOCALES, []]]);

      helpKey = (await createAccount("Help center build", "default", ["glossary:read"])).secret;
      const mobileRead = await createAccount("Mobile build", "mobile", ["glossary:read"]);
      [mobileAccount, mobileKey] = [mobileRead.id, mobileRead.secret];
      seen.help1 = await helpCenter();
      seen.mobile1 = await mobile();
      expect(glossaryOf(seen.mobile1, "fr-FR").preferredTranslations).toEqual({ Basket: "Panier" });
      expect(glossaryOf(seen.help1, "pt-PT").preferredTranslations).toEqual({ Basket: "Cesto" });
    });

    it("lets mobile say “Mon panier” once a publisher approves it, while the help center still says “Panier”", async () => {
      const { drafts } = await draft(EDITOR, term("m-basket-fr", MOBILE("fr-FR"), "Basket", "Mon panier"));
      expect((await call(EDITOR, "POST", "/api/publish", { drafts })).status).toBe(403);
      const requested = ok(await call(EDITOR, "POST", "/api/requests", { drafts, note: "Mobile says “Mon panier”" }));
      const request = requested.requests.find((r) => r.status === "pending");
      if (!request) throw new Error("the request was not stored");

      const opened = await call(ADMIN, "GET", `/api/requests/${request.id}`);
      expect(opened.status).toBe(200);
      const { changes } = opened.body as unknown as ApprovalRequest;
      const preview = host.model.previewChanges(requested.workspace, changes);
      const names = preview.map((d) => `${host.model.sourceLabel(BOOKSHOP, d.source)} · ${d.locale}`);
      expect(names).toEqual(["Bookshop · Mobile app · fr-FR"]);
      expect(preview.map((d) => d.project)).toEqual(["bookshop"]);
      expect(preview[0]?.removed).toEqual([{ list: "preferredTranslations", source: "Basket", entry: "Panier" }]);
      expect(preview[0]?.added).toEqual([{ list: "preferredTranslations", source: "Basket", entry: "Mon panier" }]);

      const approved = ok(await call(ADMIN, "POST", `/api/requests/${request.id}/approve`, { confirm: await digestOf(changes) }));
      expect(releasesOf(approved, "mobile")).toEqual([
        [1, LOCALES, []],
        [2, ["fr-FR"], []],
      ]);
      expect(releasesOf(approved, "default")).toEqual([[1, LOCALES, []]]);
      seen.mobile2 = await mobile();
      expect(glossaryOf(seen.mobile2, "fr-FR").preferredTranslations).toEqual({ Basket: "Mon panier" });
      expect(glossaryOf(await helpCenter(), "fr-FR").preferredTranslations).toEqual({ Basket: "Panier" });
    });

    it("keeps an older pin serving the old bundle, and moves only the French cache entry of mobile", async () => {
      ok(await call(ADMIN, "POST", "/api/projects/bookshop/pin", { source: "mobile", release: 1 }));
      const pinned = await mobile();
      expect(pinned.release).toBe(1);
      expect(glossaryOf(pinned, "fr-FR").preferredTranslations).toEqual({ Basket: "Panier" });
      expect((await mobile(2)).release).toBe(2);
      ok(await call(ADMIN, "POST", "/api/projects/bookshop/pin", { source: "mobile", release: null }));

      const [mobile1, mobile2, help1, help] = [seen.mobile1, seen.mobile2, seen.help1, await helpCenter()];
      if (!mobile1 || !mobile2 || !help1) throw new Error("earlier steps saw no bundle");
      expect(["fr-FR", "pt-PT"].map((l) => glossaryOf(mobile2, l).version)).toEqual(["2", "1"]);
      expect(["fr-FR", "pt-PT"].map((l) => glossaryOf(help, l).version)).toEqual(["1", "1"]);
      expect(fingerprintOf(mobile2, "pt-PT")).toBe(fingerprintOf(mobile1, "pt-PT"));
      expect(fingerprintOf(mobile2, "fr-FR")).not.toBe(fingerprintOf(mobile1, "fr-FR"));
      for (const locale of LOCALES) expect(fingerprintOf(help, locale)).toBe(fingerprintOf(help1, locale));
    });

    it("gives each source's text the wording of its own bundle, and rejects the other source's", async () => {
      const [help, app2] = [await helpCenter(), await mobile()];
      const onMobile = await translate(app2, "fr-FR", BASKET_TEXT, "Ajoutez ceci à Mon panier");
      expect(onMobile.prompt).toContain("- Basket -> Mon panier");
      expect(onMobile.accepted).toBe(true);
      expect((await translate(app2, "fr-FR", BASKET_TEXT, "Ajoutez ceci au Panier")).accepted).toBe(false);

      const onHelp = await translate(help, "fr-FR", BASKET_TEXT, "Ajoutez ceci au Panier");
      expect(onHelp.prompt).toContain("- Basket -> Panier");
      expect(onHelp.accepted).toBe(true);
      // The output check is case-sensitive, so mobile's "Mon panier" doesn't satisfy "Panier".
      expect((await translate(help, "fr-FR", BASKET_TEXT, "Ajoutez ceci à Mon panier")).accepted).toBe(false);
    });

    it("translates the same label with each source's wording over the API, and refuses the other source's", async () => {
      translateKey = (await createAccount("Translation", "*", ["translate"], "*")).secret;
      const label = { project: "bookshop", content: BASKET_TEXT, targetLocales: ["fr-FR"] };
      for (const [source, wording, other, otherReply] of [
        ["mobile", "Mon panier", "Panier", PANIER_REPLY],
        ["default", "Panier", "Mon panier", "Ajoutez ceci à Mon panier"],
      ] as const) {
        const { status, answer } = await requestTranslation({ ...label, source });
        expect(sent.map(({ system }) => system.includes(`- Basket -> ${wording}`))).toEqual([true]);
        expect(sent[0]?.system).not.toContain(`- Basket -> ${other}`);
        expect([status, answer.results["fr-FR"]?.content]).toEqual([200, `Traduit : Add this to the ${wording}`]);

        const refused = await requestTranslation({ ...label, source }, otherReply);
        expect(refused.status).toBe(TRANSLATION_STATUS.TRANSLATION_FAILED);
        expect(refused.answer.results["fr-FR"]).toMatchObject({ status: "failed", errors: [{ code: "GLOSSARY_MISMATCH" }] });
        expect(refused.answer.results["fr-FR"]).not.toHaveProperty("content");
      }
    });

    it("gives mobile “Panier” again, with the glossary it had before, once its override is removed", async () => {
      await removeDraft(ADMIN, "term:m-basket-fr");
      const current = await publishAll();
      expect(releasesOf(current, "mobile").at(-1)).toEqual([3, ["fr-FR"], []]);
      expect(releasesOf(current, "default")).toEqual([[1, LOCALES, []]]);
      const after = await mobile();
      const before = seen.mobile1;
      if (!before) throw new Error("earlier steps saw no bundle");
      expect(glossaryOf(after, "fr-FR").preferredTranslations).toEqual({ Basket: "Panier" });
      expect(glossaryOf(after, "fr-FR").version).toBe("3");
      // The version moves with every French release, so the content is what must match.
      expect(host.fingerprint({ ...glossaryOf(after, "fr-FR"), version: "" })).toBe(
        host.fingerprint({ ...glossaryOf(before, "fr-FR"), version: "" }),
      );
    });

    it("translates the label alike for both sources once the override is gone, and takes the reply mobile refused", async () => {
      const label = { project: "bookshop", content: BASKET_TEXT, targetLocales: ["fr-FR"] };
      const heard: unknown[] = [];
      for (const source of ["mobile", "default"]) {
        const { status, answer } = await requestTranslation({ ...label, source });
        heard.push([status, answer.results["fr-FR"]?.content, sent.map(({ system }) => system)]);
      }
      expect(heard[0]).toEqual([200, "Traduit : Add this to the Panier", [expect.stringContaining("- Basket -> Panier")]]);
      expect(heard[1]).toEqual(heard[0]);
      const taken = await requestTranslation({ ...label, source: "mobile" }, PANIER_REPLY);
      expect(taken.answer.results["fr-FR"]).toMatchObject({ status: "success", content: PANIER_REPLY });
    });

    it("lets the narrowest style rule win: source + language, then source, then project + language, then project", async () => {
      const tone = (id: string, where: Scope, instruction: string) => rule(id, "tone", where, "Tone", instruction);
      const layers: Array<[Entity, string, string]> = [
        [tone("t-project", PROJECT(), "Be formal."), "Be formal.", "Be formal."],
        [tone("t-project-fr", PROJECT("fr-FR"), "Be formal in French."), "Be formal in French.", "Be formal in French."],
        [tone("t-mobile", MOBILE(), "Be casual."), "Be casual.", "Be formal in French."],
        [tone("t-mobile-fr", MOBILE("fr-FR"), "Be playful."), "Be playful.", "Be formal in French."],
      ];
      const heard: Array<[string[] | undefined, string[] | undefined]> = [];
      for (const [entity] of layers) {
        await draft(ADMIN, entity);
        await publishAll();
        heard.push([instructions(glossaryOf(await mobile(), "fr-FR")).Tone, instructions(glossaryOf(await helpCenter(), "fr-FR")).Tone]);
      }
      expect(heard).toEqual(layers.map(([, onMobile, onHelp]) => [[onMobile], [onHelp]]));
      expect(instructions(glossaryOf(await mobile(), "pt-PT")).Tone).toEqual(["Be casual."]);
    });

    describe("entry states", () => {
      it("keeps a rule the source turned off, off when the project edits it, and flags that off", async () => {
        await draft(ADMIN, marker("m-returns-off", MOBILE(), "rules", "returns", "off"));
        await publishAll();
        expect(instructions(glossaryOf(await mobile(), "fr-FR")).Returns).toBeUndefined();
        expect(instructions(glossaryOf(await helpCenter(), "fr-FR")).Returns).toEqual(["Mention the 14-day returns policy."]);

        const before = releasesOf(await state(), "mobile");
        await draft(ADMIN, rule("p-returns", "returns", PROJECT(), "Returns", "Mention returns within 30 days."));
        const current = await publishAll();
        expect(instructions(glossaryOf(await helpCenter(), "fr-FR")).Returns).toEqual(["Mention returns within 30 days."]);
        expect(instructions(glossaryOf(await mobile(), "fr-FR")).Returns).toBeUndefined();
        expect(releasesOf(current, "mobile")).toEqual(before);
        expect(current.reviews.map(({ ref, reason }) => [ref, reason])).toEqual([["marker:m-returns-off", "changed"]]);
      });

      it("flags a source's off as matching nothing once the project renames the Do not translate term it hid", async () => {
        await draft(ADMIN, dnt("p-pagewise", PROJECT(), "Pagewise"), marker("m-pagewise-off", MOBILE(), "dnt", "Pagewise", "off"));
        await publishAll();
        expect(dntTerms(glossaryOf(await mobile(), "fr-FR"))).not.toContain("Pagewise");
        expect(dntTerms(glossaryOf(await helpCenter(), "fr-FR"))).toContain("Pagewise");

        await draft(ADMIN, dnt("p-pagewise", PROJECT(), "Pagewise Pro"));
        const current = await publishAll();
        expect(current.reviews.map(({ ref, reason }) => [ref, reason])).toContainEqual(["marker:m-pagewise-off", "unmatched"]);
        // Nothing is left to hide, so mobile gets the renamed term like the help center.
        expect(dntTerms(glossaryOf(await mobile(), "fr-FR"))).toContain("Pagewise Pro");
        expect(dntTerms(glossaryOf(await helpCenter(), "fr-FR"))).toContain("Pagewise Pro");
      });

      it("gives mobile a shared edit to a rule the project turned off but mobile turned on, and the help center nothing", async () => {
        await draft(
          ADMIN,
          marker("m-shipping-off", PROJECT(), "rules", "shipping", "off"),
          marker("m-shipping-on", MOBILE(), "rules", "shipping", "on"),
        );
        await publishAll();
        expect(instructions(glossaryOf(await mobile(), "fr-FR")).Shipping).toEqual(["Say shipping is free over 30 euros."]);
        expect(instructions(glossaryOf(await helpCenter(), "fr-FR")).Shipping).toBeUndefined();

        const before = await state();
        await draft(ADMIN, shippingRule("Say shipping is free over 40 euros."));
        const current = await publishAll();
        expect(releasesOf(current, "mobile").length).toBe(releasesOf(before, "mobile").length + 1);
        expect(releasesOf(current, "default")).toEqual(releasesOf(before, "default"));
        expect(instructions(glossaryOf(await mobile(), "fr-FR")).Shipping).toEqual(["Say shipping is free over 40 euros."]);
        expect(instructions(glossaryOf(await helpCenter(), "fr-FR")).Shipping).toBeUndefined();
        expect(current.reviews.map((r) => r.ref)).not.toContain("marker:m-shipping-on");
      });

      it("leaves mobile as it was when the project removes its off, and gives the help center the rule back", async () => {
        const before = await state();
        const mobileBefore = await mobile();
        await removeDraft(ADMIN, "marker:m-shipping-off");
        const current = await publishAll();
        expect(releasesOf(current, "mobile")).toEqual(releasesOf(before, "mobile"));
        expect(fingerprintOf(await mobile(), "fr-FR")).toBe(fingerprintOf(mobileBefore, "fr-FR"));
        expect(instructions(glossaryOf(await helpCenter(), "fr-FR")).Shipping).toEqual(["Say shipping is free over 40 euros."]);
      });

      it("lets a source turn on one shared Do not translate term after the project stopped using the shared list", async () => {
        await draft(
          ADMIN,
          project({ useShared: { rules: true, dnt: false, terms: true } }),
          marker("m-isbn-on", MOBILE(), "dnt", "ISBN", "on"),
        );
        await publishAll();
        expect(dntTerms(glossaryOf(await mobile(), "fr-FR"))).toEqual(["ISBN", "Pagewise Pro"]);
        expect(dntTerms(glossaryOf(await helpCenter(), "fr-FR"))).toEqual(["Pagewise Pro"]);
      });
    });

    describe("access", () => {
      it("keeps a person with a grant for mobile out of the help center's, the project's and shared changes", async () => {
        ok(
          await call(ADMIN, "POST", "/api/people", {
            email: MOBILE_EDITOR.email,
            name: "Mia",
            grants: [{ project: "bookshop", source: "mobile", locale: "*" }],
          }),
        );
        const elsewhere: Array<[string, string, Entity]> = [
          ["the help center", "x-help", term("x-help", HELP("fr-FR"), "Wishlist", "Liste de souhaits")],
          ["the project", "x-project", term("x-project", PROJECT("fr-FR"), "Wishlist", "Liste de souhaits")],
          ["shared", "x-shared", term("x-shared", SHARED("fr-FR"), "Wishlist", "Liste de souhaits")],
        ];
        for (const [where, id, entity] of elsewhere) {
          const ref = `term:${id}`;
          await draft(MOBILE_EDITOR, entity);
          expect((await publish(MOBILE_EDITOR, [ref])).status, `publishing to ${where}`).toBe(403);

          const { drafts } = await draft(EDITOR, entity);
          const asked = ok(await call(EDITOR, "POST", "/api/requests", { drafts, note: "" }));
          const request = asked.requests.find((r) => r.status === "pending");
          const approval = await call(MOBILE_EDITOR, "POST", `/api/requests/${request?.id ?? ""}/approve`, {});
          expect(approval.status, `approving a change to ${where}`).toBe(403);
          const returned = ok(await call(EDITOR, "POST", `/api/requests/${request?.id ?? ""}/withdraw`, {}));
          ok(await call(ADMIN, "POST", "/api/drafts/discard", { drafts: returned.drafts }));
        }
        expect((await state()).drafts).toEqual([]);

        // Her own source still works, and cuts only mobile's release, with no language version moved.
        const before = await state();
        await draft(MOBILE_EDITOR, { kind: "readme", value: { scope: MOBILE(), body: "Notes for the mobile team." } });
        const current = await publishAll(MOBILE_EDITOR);
        expect(releasesOf(current, "mobile").length).toBe(releasesOf(before, "mobile").length + 1);
        expect(releasesOf(current, "mobile").at(-1)).toEqual([releasesOf(before, "mobile").length + 1, [], []]);
        expect(releasesOf(current, "default")).toEqual(releasesOf(before, "default"));
      });

      it("serves a glossary only to a key that may read that source, and to no revoked key", async () => {
        const translateOnly = await createAccount("Mobile translation", "mobile", ["translate"]);
        expect((await fetchBundle("mobile", translateOnly.secret)).status).toBe(404);
        expect((await fetchBundle("default", translateOnly.secret)).status).toBe(404);

        expect((await fetchBundle("mobile", mobileKey)).status).toBe(200);
        // A source the key can't read looks like one that doesn't exist.
        expect((await fetchBundle("default", mobileKey)).status).toBe(404);
        expect((await fetchBundle("ghost", mobileKey)).status).toBe(404);

        const added = await call(ADMIN, "POST", `/api/service-accounts/${mobileAccount}/keys`, { name: "Second key" });
        expect(added.status, JSON.stringify(added.body)).toBe(200);
        const second = added.body as unknown as { id: string; secret: string };
        expect((await fetchBundle("mobile", second.secret)).status).toBe(200);
        ok(await call(ADMIN, "POST", `/api/service-accounts/${mobileAccount}/credentials/${second.id}/revoke`, {}));
        expect((await fetchBundle("mobile", second.secret)).status).toBe(401);
        expect((await fetchBundle("mobile", mobileKey)).status).toBe(200);
      });
    });

    it("uses the deployment's model by default, a narrowed list only for mobile, and refuses a model that isn't allowed", async () => {
      const resolve = async (source: string, model?: string) => {
        const current = await state();
        if (!current.models) throw new Error("the deployment has no models");
        return host.model.resolveModelSettings({
          catalog: current.models,
          settings: current.modelSettings,
          workspace: current.workspace,
          project: "bookshop",
          source,
          locale: "fr-FR",
          ...(model === undefined ? {} : { request: { model } }),
        });
      };
      expect([await resolve("default"), await resolve("mobile")]).toEqual([{ chain: ["model-a"] }, { chain: ["model-a"] }]);

      const before = await state();
      const response = await call(ADMIN, "POST", "/api/model-settings", {
        scope: MOBILE(),
        settings: { allowed: ["model-b", "model-c"] },
        revision: 0,
      });
      const current = ok(response);
      expect(current.releases).toEqual(before.releases);
      expect(await resolve("mobile")).toEqual({ chain: ["model-b"] });
      expect(await resolve("default")).toEqual({ chain: ["model-a"] });
      expect(await resolve("default", "model-a")).toEqual({ chain: ["model-a"] });
      await expect(resolve("mobile", "model-a")).rejects.toThrow(/Model "model-a" isn't allowed for source "mobile" in project "bookshop"/);
    });

    it("moves the matching of the source whose release carries new inflection rules, and no other", async () => {
      await draft(ADMIN, term("m-child", MOBILE("fr-FR"), "Child", "Enfant", { inflections: true }));
      await publishAll();
      const text = "Children's books";
      const without = await translate(await mobile(), "fr-FR", text, "Livres pour Enfant");
      expect(without.prompt).not.toContain("- Child -> Enfant");

      const [before, mobileBefore, helpBefore] = [await state(), await mobile(), await helpCenter()];
      await draft(ADMIN, { kind: "inflection", value: { language: "en", scope: SHARED(), words: [["child", "children"]] } });
      const current = await publishAll();
      expect(releasesOf(current, "mobile").length).toBe(releasesOf(before, "mobile").length + 1);
      expect(releasesOf(current, "mobile").at(-1)?.[1]).toEqual(["fr-FR"]);
      expect(releasesOf(current, "default")).toEqual(releasesOf(before, "default"));
      const withRules = await mobile();
      // The rules aren't hashed, so the French version moving is what makes hosts translate it again.
      expect(Number(glossaryOf(withRules, "fr-FR").version)).toBe(Number(glossaryOf(mobileBefore, "fr-FR").version) + 1);
      expect(fingerprintOf(withRules, "fr-FR")).not.toBe(fingerprintOf(mobileBefore, "fr-FR"));
      expect(fingerprintOf(withRules, "pt-PT")).toBe(fingerprintOf(mobileBefore, "pt-PT"));
      const helpAfter = await helpCenter();
      for (const locale of LOCALES) expect(fingerprintOf(helpAfter, locale)).toBe(fingerprintOf(helpBefore, locale));
      expect(withRules.inflectionRules).toEqual({ en: { words: [["child", "children"]] } });
      expect((await translate(withRules, "fr-FR", text, "Livres pour Enfant")).prompt).toContain("- Child -> Enfant");
      // The help center keeps the bundle it had until a release of its own carries the rules.
      expect((await helpCenter()).inflectionRules).toBeUndefined();
    });

    it("leaves the help center's Portuguese as it was when mobile stops using Portuguese", async () => {
      await draft(ADMIN, term("m-basket-pt", MOBILE("pt-PT"), "Basket", "Carrinho"));
      await publishAll();
      expect(glossaryOf(await mobile(), "pt-PT").preferredTranslations).toEqual({ Basket: "Carrinho" });
      const [before, helpBefore] = [await state(), await helpCenter()];

      await draft(
        ADMIN,
        project({
          sources: [
            { id: "default", name: "Help center" },
            { id: "mobile", name: "Mobile app", locales: ["fr-FR"] },
          ],
        }),
      );
      const current = await publishAll();
      expect(releasesOf(current, "mobile").at(-1)?.[2]).toEqual(["pt-PT"]);
      expect([...(await mobile()).glossaries.keys()]).toEqual(["fr-FR"]);
      expect(current.workspace.terms.map((t) => t.id)).not.toContain("m-basket-pt");
      expect(current.workspace.terms.map((t) => t.id)).toContain("g-basket-pt");

      const helpAfter = await helpCenter();
      expect(releasesOf(current, "default")).toEqual(releasesOf(before, "default"));
      expect(glossaryOf(helpAfter, "pt-PT")).toEqual(glossaryOf(helpBefore, "pt-PT"));
      expect(fingerprintOf(helpAfter, "pt-PT")).toBe(fingerprintOf(helpBefore, "pt-PT"));
    });

    it("translates French back into the project's language, without turning a preferred translation around", async () => {
      // "Panier" is what the French list writes for "Basket", and French calls trainers "baskets".
      const request = {
        project: "bookshop",
        source: "default",
        sourceLocale: "fr-FR",
        content: "Rangez le Panier près des Basket chez Pagewise Pro.",
        targetLocales: ["en-GB", "pt-PT"],
      };
      const { answer } = await requestTranslation(request, "Put the trolley beside the trainers at Pagewise Pro.");
      expect(sent).toHaveLength(2);
      for (const { system } of sent) {
        expect(system).not.toMatch(/^- .+ -> /m);
        expect(system).toContain("- Pagewise Pro");
        expect(system).toContain("Be formal.");
      }
      for (const locale of request.targetLocales)
        expect(answer.results[locale]).toMatchObject({ status: "success", errors: [], warnings: [] });

      const renamed = await requestTranslation(
        { ...request, targetLocales: ["en-GB"] },
        "Put the trolley beside the trainers at Wise Page.",
      );
      expect(renamed.answer.results["en-GB"]).toMatchObject({ status: "failed", errors: [{ code: "GLOSSARY_MISMATCH" }] });
    });

    it("counts the usage of a model without a price, and estimates only what has one", async () => {
      ok(await call(ADMIN, "POST", "/api/model-settings", { scope: HELP("pt-PT"), settings: { chain: ["model-b"] }, revision: 0 }));
      // In both orders, so that neither the first nor the last model decides whether there is a total.
      for (const targetLocales of [LOCALES, [...LOCALES].reverse()]) {
        const request = { project: "bookshop", source: "default", content: BASKET_TEXT, targetLocales };
        const { status, answer } = await requestTranslation(request);
        expect(status).toBe(200);
        expect(answer.results["fr-FR"]).toMatchObject({ modelsUsed: ["model-a"], usage: { estimatedCostUsd: 0.00012 } });
        const unpriced = answer.results["pt-PT"];
        expect(unpriced).toMatchObject({
          status: "success",
          modelsUsed: ["model-b"],
          usage: { calls: 1, inputTokens: 100, outputTokens: 10, complete: true },
        });
        expect(unpriced?.usage).not.toHaveProperty("estimatedCostUsd");
        expect(answer.usage).toMatchObject({ calls: 2, inputTokens: 200, outputTokens: 20, complete: true });
        expect(answer.usage).not.toHaveProperty("estimatedCostUsd");
      }
    });

    it("gives a second project its own preferred translation and style for the same text, and never the first's", async () => {
      const bookclub: Project = { ...BOOKSHOP, id: "bookclub", name: "Book club", sources: [{ id: "default", name: "Website" }] };
      await draft(
        ADMIN,
        { kind: "project", value: bookclub },
        term("p-wishlist", PROJECT("fr-FR"), "Wishlist", "Liste de souhaits"),
        term("c-wishlist", scope("bookclub", "fr-FR"), "Wishlist", "Liste d'envies"),
        rule("c-tone", "tone", scope("bookclub"), "Tone", "Address the reader as tu."),
      );
      await publishAll();
      for (const [project, wording, style, others] of [
        ["bookshop", "Liste de souhaits", "Be formal in French.", ["Liste d'envies", "Address the reader as tu."]],
        ["bookclub", "Liste d'envies", "Address the reader as tu.", ["Liste de souhaits", "Be formal"]],
      ] as const) {
        const request = { project, source: "default", content: "Open your Wishlist", targetLocales: ["fr-FR"] };
        const { status, answer } = await requestTranslation(request);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.system).toContain(`- Wishlist -> ${wording}`);
        expect(sent[0]?.system).toContain(style);
        for (const other of others) expect(sent[0]?.system).not.toContain(other);
        expect([status, answer.results["fr-FR"]?.content]).toEqual([200, `Traduit : Open your ${wording}`]);
      }
    });

    it("translates only the texts each source's saved settings select, and cuts no release for saving them", async () => {
      const selected = { default: "title", mobile: "body" } as const;
      const before = (await state()).releases;
      const sources = saved.sources.map((source) => ({
        ...source,
        format: "json" as const,
        fields: [selected[source.id as keyof typeof selected]],
      }));
      await draft(ADMIN, project({ sources }));
      expect((await publishAll()).releases).toEqual(before);

      const content = { title: "New arrivals", body: "Browse the shelves", note: "Staff only" };
      for (const source of ["default", "mobile"] as const) {
        const field = selected[source];
        const { status, answer } = await requestTranslation({ project: "bookshop", source, content, targetLocales: ["fr-FR"] });
        expect([status, answer.results["fr-FR"]?.content]).toEqual([200, { ...content, [field]: `Traduit : ${content[field]}` }]);
        expect(Object.values(content).filter((value) => sent.some(({ prompt }) => prompt.includes(value)))).toEqual([content[field]]);
      }
    });
  });
}
