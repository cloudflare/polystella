import { translateSegments } from "@cloudflare/polystella-core";
import { expect, it, vi } from "vitest";

import { ORIGIN, translationApp } from "./translate-app.js";

vi.mock(import("@cloudflare/polystella-core"), async (original) => {
  const core = await original();
  return { ...core, translateSegments: vi.fn(core.translateSegments) };
});

it("answers and logs at once when one locale crashes, and sends no more calls for the others", async () => {
  let sent = 0;
  let reached: () => void = () => undefined;
  const german = new Promise<void>((resolve) => (reached = resolve));
  const { app, records, request } = await translationApp(["de-DE", "fr-FR"], () => ({
    modelId: "alpha",
    // Ignores its signal and answers late. That frees places at the gate, which no waiting call may take.
    async translate(_system, _prompt, _signal, onResponse) {
      sent += 1;
      reached();
      await new Promise((done) => setTimeout(done, 150));
      onResponse?.({ inputTokens: 7, outputTokens: 1 });
      return "Hallo";
    },
  }));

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
  await new Promise((done) => setTimeout(done, 500));
  expect(sent).toBe(4);
  // The key is free again: a retry runs, and here crashes the same way.
  expect((await send()).status).toBe(500);
});
