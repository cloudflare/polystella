import { describe, expect, it } from "vitest";

import { EMPTY_GLOSSARY, OutputExhaustedError } from "@cloudflare/polystella-core";
import { createWorkersAIBindingTranslator, ProviderTimeoutError } from "@cloudflare/polystella-core/providers/workers-ai";

import type { PolystellaEmdashOptions } from "../src/server/options.js";
import { publicTranslationFailure, translationFailureMessage } from "../src/server/routes/failures.js";
import { createTranslator } from "../src/server/routes/provider.js";
import { translateContentFields } from "../src/server/translate-content.js";

describe("publicTranslationFailure", () => {
  it("explains Workers AI timeouts and hides other provider errors", () => {
    const timeout = Object.assign(new Error("3046: Request timeout"), { name: "AiError" });
    expect(publicTranslationFailure(timeout)).toBe(
      "The translation model timed out (Workers AI error 3046). Try again, or translate fewer fields at once or pick a faster model.",
    );
    expect(publicTranslationFailure(new ProviderTimeoutError(200_000))).toBe(
      "The translation model timed out (no reply within 200 s). Try again, or translate fewer fields at once or pick a faster model.",
    );
    expect(publicTranslationFailure(Object.assign(new Error("5007: private detail"), { name: "AiError" }))).toBe(
      "PolyStella translation failed",
    );
  });

  it("shows why a translation that still misses a glossary entry failed", async () => {
    const failure = await translateContentFields({
      values: { title: "The edge" },
      translator: { modelId: "test", translate: async () => "@@field:0@@\nLe bord" },
      glossary: { ...EMPTY_GLOSSARY, preferredTranslations: { edge: "bordure" } },
      sourceLocale: "en-US",
      targetLocale: "fr-FR",
    }).catch((error: unknown) => error);
    expect(publicTranslationFailure(failure)).toBe(
      '[polystella] translation missed glossary entries in 1 segment(s), first "field:0": "edge" must be translated as "bordure"',
    );
  });

  it("shows why a text that is still the source text failed", async () => {
    const failure = await translateContentFields({
      values: { title: "The bakery opens before sunrise." },
      translator: { modelId: "test", translate: async () => "@@field:0@@\nThe bakery opens before sunrise." },
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "fr-FR",
    }).catch((error: unknown) => error);
    expect(publicTranslationFailure(failure)).toBe(
      '[polystella] model returned the source text in 1 segment(s), first "field:0" ("The bakery opens before sunrise."): this is still the source text; if it should stay the same, add its words to the glossary\'s do-not-translate list',
    );
  });

  it("shows output exhaustion by its error type, not its text", () => {
    const exhausted = new OutputExhaustedError({ modelId: "m", maxTokens: 256, segmentId: "title" });
    expect(publicTranslationFailure(exhausted)).toBe(exhausted.message);
    expect(publicTranslationFailure(new Error(exhausted.message))).toBe("PolyStella translation failed");
  });

  it("shows the binding's clear error for a reply that isn't JSON, such as a stream", async () => {
    const translator = createWorkersAIBindingTranslator({ modelId: "m", maxTokens: 256, run: async () => new ReadableStream() });
    const error: unknown = await translator.translate("system", "user").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(publicTranslationFailure(error)).toBe((error as Error).message);
  });

  it("logs the provider's reply info with the raw error", () => {
    const logged: unknown[] = [];
    const log = { error: (_message: string, data: unknown) => logged.push(data) } as unknown as Parameters<
      typeof translationFailureMessage
    >[1];
    const error = new Error("[polystella] no segment markers in the model response.");
    Object.defineProperty(error, "providerResponse", { value: { finishReason: "length", reasoningTokens: 8000 } });
    translationFailureMessage(error, log, "content", true, "id-1");
    expect(logged).toEqual([
      expect.objectContaining({ raw: [expect.objectContaining({ providerResponse: { finishReason: "length", reasoningTokens: 8000 } })] }),
    ]);
  });
});

describe("createTranslator", () => {
  it("sends the model's params, with the locale's enable_thinking while it uses its code model", async () => {
    const inputs: unknown[] = [];
    const options = {
      provider: { kind: "workers-ai-binding", binding: "AI" },
      models: {
        allowed: ["glm", "kimi"],
        defaults: { default: { model: "glm", enable_thinking: false }, "ja-JP": { model: "glm", enable_thinking: true } },
        params: { kimi: { reasoning_effort: "high" } },
      },
    } as unknown as PolystellaEmdashOptions;
    const env = { AI: { run: async (_model: string, input: unknown) => (inputs.push(input), { response: "@@a@@\nHallo" }) } };
    const log = { error: () => undefined } as unknown as Parameters<typeof createTranslator>[4];
    const dependencies = { getEnv: async () => env, now: () => new Date() };
    for (const locale of ["de-DE", "ja-JP"])
      await createTranslator(options, env, "glm", locale, log, dependencies).translate("system", "user");
    // An editor picked kimi for ja-JP in the admin: ja-JP's thinking setting belongs to glm, so it isn't sent.
    await createTranslator(options, env, "kimi", "ja-JP", log, dependencies).translate("system", "user");
    expect(inputs).toEqual([
      expect.objectContaining({ chat_template_kwargs: { enable_thinking: false } }),
      expect.objectContaining({ chat_template_kwargs: { enable_thinking: true } }),
      expect.not.objectContaining({ chat_template_kwargs: expect.anything() }),
    ]);
    expect(inputs[2]).toMatchObject({ reasoning_effort: "high" });
  });

  it("passes temperature and timeouts to the translator, run settings winning over the deployment's", async () => {
    const glm = "@cf/zai-org/glm-4.7-flash";
    const inputs: Array<Record<string, unknown>> = [];
    const env = {
      AI: {
        run: async (_model: string, input: Record<string, unknown>) => (
          inputs.push(input),
          new ReadableStream({ cancel: () => undefined })
        ),
      },
    };
    const log = { error: () => undefined } as unknown as Parameters<typeof createTranslator>[4];
    const dependencies = { getEnv: async () => env, now: () => new Date() };
    const options = {
      provider: { kind: "workers-ai-binding", binding: "AI", temperature: 0.1, firstTokenTimeoutMs: 60_000 },
      models: { allowed: [glm], defaults: glm },
    } as unknown as PolystellaEmdashOptions;

    const deployment = createTranslator(options, env, glm, "de-DE", log, dependencies, undefined, undefined, { firstTokenTimeoutMs: 5 });
    await expect(deployment.translate("system", "user")).rejects.toThrow("sent no token");
    expect(inputs[0]).toMatchObject({ temperature: 0.1 });

    const tuned = createTranslator(options, env, glm, "de-DE", log, dependencies, undefined, undefined, {
      temperature: 0.8,
      firstTokenTimeoutMs: 5,
    });
    await expect(tuned.translate("system", "user")).rejects.toThrow("sent no token");
    expect(inputs[1]).toMatchObject({ temperature: 0.8 });
  });

  it("passes the streamed-reply settings to the translator", async () => {
    const glm = "@cf/zai-org/glm-4.7-flash";
    const inputs: unknown[] = [];
    const env = {
      AI: { run: async (_model: string, input: unknown) => (inputs.push(input), new ReadableStream({ cancel: () => undefined })) },
    };
    const log = { error: () => undefined } as unknown as Parameters<typeof createTranslator>[4];
    const dependencies = { getEnv: async () => env, now: () => new Date() };
    const withProvider = (provider: Record<string, unknown>) =>
      ({
        provider: { kind: "workers-ai-binding", binding: "AI", ...provider },
        models: { allowed: [glm], defaults: glm },
      }) as unknown as PolystellaEmdashOptions;

    const stalled = createTranslator(withProvider({ firstTokenTimeoutMs: 5 }), env, glm, "de-DE", log, dependencies);
    await expect(stalled.translate("system", "user")).rejects.toThrow("did not answer within 0.005 s: its streamed reply sent no token");
    expect(inputs[0]).toMatchObject({ stream: true });

    const single = createTranslator(withProvider({ stream: false }), env, glm, "de-DE", log, dependencies);
    await expect(single.translate("system", "user")).rejects.toThrow("This request didn't ask for a stream.");
    expect(inputs[1]).not.toHaveProperty("stream");
  });
});
