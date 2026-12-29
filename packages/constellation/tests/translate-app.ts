import type { Entity } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { type Constellation, type ConstellationOptions, createConstellation, memorySnapshots } from "../src/server/index.js";
import type { TranslationRecord } from "../src/translation/translate.js";
import { project, previewing, readingEverything } from "./fixtures.js";

export const ORIGIN = "https://constellation.test";

export interface TranslationApp {
  app: Constellation;
  /** One record per translation request, in order. */
  records: (TranslationRecord | undefined)[];
  /** The body and headers of a request to translate from the project "blog", for `fetch` and `node:http` alike. */
  request(body: object): { method: string; headers: Record<string, string>; body: string };
  /** Sends that request to the app itself. */
  translate(body: object): Promise<Response>;
}

/** An app on SQLite with one project, "blog", written in English and translated by `translator`. */
export async function translationApp(
  locales: string[],
  translator: NonNullable<ConstellationOptions["translator"]>,
  options: Partial<ConstellationOptions> = {},
): Promise<TranslationApp> {
  const records: TranslationApp["records"] = [];
  const app = readingEverything(previewing(createConstellation))({
    db: sqlite(),
    snapshots: memorySnapshots(),
    admins: ["inger@example.com"],
    identity: async () => ({ email: "inger@example.com" }),
    models: { available: [{ id: "alpha" }] },
    log: ({ route, translation }) => {
      if (route === "/api/v1/translate") records.push(translation);
    },
    translator,
    ...options,
  });
  const json = { "content-type": "application/json" };
  const post = async (path: string, body: unknown) => {
    const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: json, body: JSON.stringify(body) }));
    return (await response.json()) as { drafts: unknown[]; key: { secret: string } };
  };
  const blog: Entity = { kind: "project", value: project("blog", locales) };
  const { drafts } = await post("/api/drafts", { items: [{ after: blog, base: null }] });
  await post("/api/publish", { drafts, note: "" });
  const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate"] }];
  const { key } = await post("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } });
  const request = (body: object) => ({
    method: "POST",
    headers: { ...json, authorization: `Bearer ${key.secret}` },
    body: JSON.stringify(body),
  });
  return { app, records, request, translate: (body) => app.fetch(new Request(`${ORIGIN}/api/v1/translate`, request(body))) };
}
