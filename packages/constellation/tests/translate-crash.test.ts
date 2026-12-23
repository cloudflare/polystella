import { type ProviderResponseInfo, translateSegments } from "@cloudflare/polystella-core";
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

it("stops the other locales when one crashes, and counts what they spent before the log is written", async () => {
  const signals: (AbortSignal | undefined)[] = [];
  let reached: () => void = () => undefined;
  const german = new Promise<void>((resolve) => (reached = resolve));
  const events: unknown[] = [];
  const { fetch } = createConstellation({
    db: sqlite(),
    snapshots: memorySnapshots(),
    admins: ["inger@example.com"],
    identity: async () => ({ email: "inger@example.com" }),
    models: { available: [{ id: "alpha" }] },
    log: (record) => events.push(record.translation),
    translator: () => ({
      modelId: "alpha",
      async translate(_system, _prompt, signal, onResponse?: (info: ProviderResponseInfo) => void) {
        signals.push(signal);
        reached();
        await new Promise((stopped) => signal?.addEventListener("abort", stopped));
        // A provider that needs a moment to stop, and only then says what it used.
        await new Promise((done) => setTimeout(done, 20));
        onResponse?.({ inputTokens: 7, outputTokens: 1 });
        events.push("provider stopped");
        throw new Error("stopped");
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
  events.length = 0;

  const { translateSegments: real } = await vi.importActual<typeof import("@cloudflare/polystella-core")>("@cloudflare/polystella-core");
  vi.mocked(translateSegments).mockImplementation(async (options) => {
    if (options.targetLocale === "de-DE") return real(options);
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
  const sent = signals.length;
  expect(sent).toBeGreaterThan(0);
  expect(events).toEqual([
    ...signals.map(() => "provider stopped"),
    expect.objectContaining({ status: "crashed", usage: expect.objectContaining({ calls: sent, inputTokens: 7 * sent, complete: true }) }),
  ]);
  await new Promise((done) => setTimeout(done, 300));
  expect(signals).toHaveLength(sent);
});
