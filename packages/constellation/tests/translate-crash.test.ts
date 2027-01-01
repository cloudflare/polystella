import { type ProviderResponseInfo, translateSegments } from "@cloudflare/polystella-core";
import { expect, it, vi } from "vitest";

import { nodeCapacity, sqlite } from "../src/node/index.js";
import { ORIGIN, translationApp } from "./translate-app.js";

vi.mock(import("@cloudflare/polystella-core"), async (original) => {
  const core = await original();
  return { ...core, translateSegments: vi.fn(core.translateSegments) };
});

it.each([
  ["", undefined],
  [", and gives back every slot of shared capacity", nodeCapacity(sqlite(), { wake: () => undefined })],
])("answers and logs at once when one locale crashes, and sends no more calls for the others%s", async (_, capacity) => {
  let sent = 0;
  let reached: () => void = () => undefined;
  const german = new Promise<void>((resolve) => (reached = resolve));
  const translator = () => ({
    modelId: "alpha",
    // Ignores its signal and answers late. That frees places at the gate, which no waiting call may take.
    async translate(_system: string, _prompt: string, _signal?: AbortSignal, onResponse?: (info: ProviderResponseInfo) => void) {
      sent += 1;
      if (sent === 4) reached();
      await new Promise((done) => setTimeout(done, 150));
      onResponse?.({ inputTokens: 7, outputTokens: 1 });
      return "Hallo";
    },
  });
  const { app, records, request } = await translationApp(["de-DE", "fr-FR"], translator, { capacity });

  const { translateSegments: real } = await vi.importActual<typeof import("@cloudflare/polystella-core")>("@cloudflare/polystella-core");
  vi.mocked(translateSegments).mockImplementation(async (options) => {
    // Without a retry it is the check of the sizes, which sends nothing.
    if (options.targetLocale === "de-DE" || options.maxRetries === 0) return real(options);
    await german;
    throw new Error("A bug of ours");
  });
  const long = "word ".repeat(900).trim();
  const { headers, ...init } = request({ content: Array.from({ length: 5 }, () => long).join("\n\n"), targetLocales: ["de-DE", "fr-FR"] });
  const send = () =>
    app.fetch(new Request(`${ORIGIN}/api/v1/translate`, { ...init, headers: { ...headers, "idempotency-key": "order-1" } }));
  const answer = await send();
  expect(answer.status).toBe(500);
  expect(await answer.json()).toMatchObject({ error: "Something went wrong" });
  // Five paragraphs of one call each, four at once: one was still waiting. No tokens, because no call had answered yet.
  expect(records).toMatchObject([{ status: "crashed", usage: { calls: 4, inputTokens: 0, complete: false } }]);
  if (capacity) expect((await capacity.status()).inUse.immediate).toBe(0);
  await new Promise((done) => setTimeout(done, 500));
  expect(sent).toBe(4);
  // The key is free again: a retry runs, and here crashes the same way.
  expect((await send()).status).toBe(500);
});
