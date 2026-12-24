import { translateSegments } from "@cloudflare/polystella-core";
import { expect, it, vi } from "vitest";

import type { Entity } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { project } from "./fixtures.js";

vi.mock(import("@cloudflare/polystella-core"), async (original) => {
  const core = await original();
  return { ...core, translateSegments: vi.fn(core.translateSegments) };
});

const ORIGIN = "https://constellation.test";

it("answers and logs at once when one locale crashes, and sends no more calls for the others", async () => {
  let sent = 0;
  let reached: () => void = () => undefined;
  const german = new Promise<void>((resolve) => (reached = resolve));
  const records: unknown[] = [];
  const { fetch } = createConstellation({
    db: sqlite(),
    snapshots: memorySnapshots(),
    admins: ["inger@example.com"],
    identity: async () => ({ email: "inger@example.com" }),
    models: { available: [{ id: "alpha" }] },
    log: (record) => records.push(record.translation),
    translator: () => ({
      modelId: "alpha",
      // Ignores its signal and answers late. That frees places at the gate, which no waiting call may take.
      async translate(_system, _prompt, _signal, onResponse) {
        sent += 1;
        reached();
        await new Promise((done) => setTimeout(done, 150));
        onResponse?.({ inputTokens: 7, outputTokens: 1 });
        return "Hallo";
      },
    }),
  });
  const post = async (path: string, body: unknown, headers = {}) => {
    const request = { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
    const response = await fetch(new Request(`${ORIGIN}${path}`, request));
    return { status: response.status, body: (await response.json()) as { drafts: { ref: string }[]; key: { secret: string } } };
  };
  const blog: Entity = { kind: "project", value: project("blog", ["de-DE", "fr-FR"]) };
  const { body: drafted } = await post("/api/drafts", { items: [{ after: blog }] });
  await post("/api/publish", { refs: drafted.drafts.map((d) => d.ref), note: "" });
  const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate"] }];
  const { body: account } = await post("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } });
  records.length = 0;

  const { translateSegments: real } = await vi.importActual<typeof import("@cloudflare/polystella-core")>("@cloudflare/polystella-core");
  vi.mocked(translateSegments).mockImplementation(async (options) => {
    // Without a retry it is the check of the sizes, which sends nothing.
    if (options.targetLocale === "de-DE" || options.maxRetries === 0) return real(options);
    await german;
    throw new Error("A bug of ours");
  });
  const long = "word ".repeat(2000).trim();
  const answer = await post(
    "/api/v1/translate",
    { content: Array.from({ length: 6 }, () => long).join("\n\n"), targetLocales: ["de-DE", "fr-FR"] },
    { authorization: `Bearer ${account.key.secret}` },
  );
  expect(answer).toMatchObject({ status: 500, body: { error: "Something went wrong" } });
  // Six paragraphs of one call each, four at once: two were still waiting. No tokens, because no call had answered yet.
  expect(records).toMatchObject([{ status: "crashed", usage: { calls: 4, inputTokens: 0, complete: false } }]);
  await new Promise((done) => setTimeout(done, 500));
  expect(sent).toBe(4);
});
