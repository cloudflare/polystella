import { parseGlossaryBundle } from "@cloudflare/polystella-core";
import { hashGlossary } from "@cloudflare/polystella-core/cli/glossary";
import { expect, it } from "vitest";

import { type Entity, type GlossaryBundle, type Scope, buildDefaultLocales, previewChanges, previewDigest } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import {
  GLOBAL,
  SHARED_DE,
  at,
  change,
  project,
  rule,
  workspace,
  previewing,
  readingEverything,
  type EverythingAnswer,
} from "./fixtures.js";

const ruled = (id: string, ruleId: string, scope: Scope): Entity => ({
  kind: "rule",
  value: rule(id, ruleId, scope, `${ruleId} of ${id}`),
});

/**
 * A blog that uses the shared Tone and Length. The shop had its own Length before either was shared, so versions that
 * looked at every project released the blog with Length first. Its stored release is put in that order.
 */
async function releasedBefore() {
  const db = sqlite();
  const snapshots = memorySnapshots();
  const app = readingEverything(previewing(createConstellation))({
    db,
    snapshots,
    admins: ["a@example.com"],
    identity: async () => ({ email: "a@example.com" }),
    log: () => {},
  });
  const call = async (path: string, body?: object): Promise<EverythingAnswer> => {
    const init = body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as EverythingAnswer;
  };
  const publish = async (...entities: Entity[]) => {
    await call("/api/drafts", { items: entities.map((after) => ({ after, base: null })) });
    return call("/api/publish", { drafts: (await call("/api/everything")).drafts });
  };
  const blog = (state: EverythingAnswer) => state.releases.filter((r) => r.project === "blog");
  const newest = async () => {
    const [row] = await db.all("SELECT snapshot FROM releases WHERE project = 'blog' ORDER BY number DESC LIMIT 1");
    const key = String(row?.snapshot);
    return { key, bundle: JSON.parse(snapshots.entries.get(key) ?? "") as GlossaryBundle };
  };

  const shop: Entity = { kind: "project", value: project("shop", ["de-DE"]) };
  await publish(shop, ruled("shop", "Length", at("shop", "global")));
  await publish(
    { kind: "project", value: project("blog", ["de-DE", "ja-JP"]) },
    ruled("shared", "Tone", GLOBAL),
    ruled("shared-2", "Length", GLOBAL),
  );
  const { key, bundle } = await newest();
  for (const glossary of Object.values(bundle.locales)) glossary.styleRules.reverse();
  snapshots.entries.set(key, JSON.stringify(bundle));
  return { snapshots, call, publish, blog, newest };
}

const orderOf = (bundle: GlossaryBundle, locale: string) => bundle.locales[locale]?.styleRules.map((r) => r.category);

it("releases nothing by itself: a stored release keeps its order until the project's next one", async () => {
  const { snapshots, call, publish, blog, newest } = await releasedBefore();
  const stored = new Map(snapshots.entries);
  expect(blog(await call("/api/everything"))).toHaveLength(1);
  // Nor does someone else's publish.
  expect(blog(await publish(ruled("shop-tone", "Tone", at("shop", "global"))))).toHaveLength(1);
  for (const [key, file] of stored) expect(snapshots.entries.get(key)).toBe(file);
  expect(orderOf((await newest()).bundle, "de-DE")).toEqual(["Length", "Tone"]);
});

it("accepts that a release naming only de-DE also has the new order for ja-JP, whose version stays", async () => {
  const { publish, blog, newest } = await releasedBefore();
  const before = (await newest()).bundle;
  const released = blog(await publish(ruled("german", "Numbers", SHARED_DE)));
  expect(released.map((r) => r.locales).at(-1)).toEqual(["de-DE"]);

  const after = (await newest()).bundle;
  expect(orderOf(before, "ja-JP")).toEqual(["Length", "Tone"]);
  expect(orderOf(after, "ja-JP")).toEqual(["Tone", "Length"]);
  expect(orderOf(after, "de-DE")).toEqual(["Tone", "Length", "Numbers"]);
  expect([before, after].map((b) => b.locales["ja-JP"]?.version)).toEqual(["1", "1"]);
  // Builds compare the text as well, so they notice.
  const hashOf = (bundle: GlossaryBundle) => {
    const glossary = parseGlossaryBundle(bundle, "bundle").locales["ja-JP"];
    return glossary && hashGlossary(glossary);
  };
  expect(hashOf(after)).not.toBe(hashOf(before));
});

// Another project's earlier rule with the same ruleId must not move this project's rules, or its fingerprint.
const withOther = (earlier: boolean) =>
  workspace({
    projects: { blog: project("blog", ["de-DE"]), shop: project("shop", ["de-DE"]) },
    rules: [
      ...(earlier ? [rule("shop-length", "Length", at("shop", "global"), "Shop length")] : []),
      rule("tone", "Tone", GLOBAL, "Tone"),
      rule("length", "Length", GLOBAL, "Length"),
    ],
  });

it("orders the locales content is written in the same, whatever another project defined first", () => {
  const categories = (ws: ReturnType<typeof withOther>) =>
    Object.values(buildDefaultLocales(ws, "blog", "default", 1).locales).map((g) => g.styleRules.map((r) => r.category));
  expect(categories(withOther(true))).toEqual([["Tone", "Length"]]);
  expect(categories(withOther(true))).toEqual(categories(withOther(false)));
});

it("fingerprints a publish the same whatever order another project gave the rules", async () => {
  const edit = [change(null, { kind: "rule", value: rule("de", "Numbers", SHARED_DE, "Numbers") })];
  const [plain, crowded] = [withOther(false), withOther(true)];
  expect(await previewDigest(crowded, edit)).toBe(await previewDigest(plain, edit));
  expect(previewChanges(crowded, edit)).toEqual(previewChanges(plain, edit));
});
