import { afterEach, describe, expect, it, vi } from "vitest";

import type { CatalogProviderConfig } from "../../src/cli/config.js";
import { createPriceLookup, createTranslator } from "../../src/cli/provider.js";

const catalogEntry = {
  name: "@cf/test/model",
  properties: [
    {
      property_id: "price",
      value: [
        { unit: "per M input tokens", price: 0.152, currency: "USD" },
        { unit: "per M output tokens", price: 0.5, currency: "USD" },
        { unit: "per M cached input tokens", price: 0.03, currency: "USD" },
      ],
    },
  ],
};

const workers: CatalogProviderConfig = {
  kind: "workers-ai",
  accountId: "acct",
  apiToken: "SECRET",
  model: "@cf/test/model",
  maxTokens: 8192,
  batchInputTokenBudget: 4000,
};

function stubFetch(response: () => Response) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("createTranslator", () => {
  it("sends the configured temperature, and none when unset", async () => {
    const reply = () => Response.json({ result: { response: "OK" }, success: true });
    const fetchMock = stubFetch(reply);
    await createTranslator(workers, "pt-BR").translate("system", "user");
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).not.toHaveProperty("temperature");
    await createTranslator({ ...workers, temperature: 0.2, timeoutMs: 5000 }, "pt-BR").translate("system", "user");
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))).toMatchObject({ temperature: 0.2 });

    const anthropicFetch = stubFetch(() => Response.json({ content: [{ type: "text", text: "OK" }] }));
    const anthropic: CatalogProviderConfig = {
      kind: "anthropic",
      apiKey: "k",
      model: "claude-sonnet-4-6",
      maxTokens: 1024,
      batchInputTokenBudget: 4000,
      temperature: 0.5,
    };
    await expect(createTranslator(anthropic, "pt-BR").translate("system", "user")).resolves.toBe("OK");
    expect(JSON.parse(String(anthropicFetch.mock.calls[0]![1]!.body))).toMatchObject({ temperature: 0.5 });
  });
});

describe("createTranslator timeouts", () => {
  it("applies timeoutMs, so a request that never answers fails with a timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
      ),
    );
    await expect(createTranslator({ ...workers, timeoutMs: 20 }, "pt-BR").translate("system", "user")).rejects.toThrow(
      /did not answer within 0\.02 s/,
    );
  });
});

describe("createPriceLookup", () => {
  it("reads the Workers AI catalog with the Bearer token and parses the price when there is no endpoint", async () => {
    const fetchMock = stubFetch(() => Response.json({ result: [catalogEntry] }));
    await expect(createPriceLookup(workers)("@cf/test/model")).resolves.toEqual({
      inputPerMillion: 0.152,
      outputPerMillion: 0.5,
      cachedInputPerMillion: 0.03,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/models/search?search=%40cf%2Ftest%2Fmodel");
    expect(init?.headers).toEqual({ Authorization: "Bearer SECRET" });
  });

  it("never calls the catalog, and so never sends the token, when a custom endpoint is set", async () => {
    const fetchMock = stubFetch(() => Response.json({ result: [catalogEntry] }));
    const lookup = createPriceLookup({ ...workers, endpoint: "https://gateway.test/workers-ai" });
    await expect(lookup("@cf/test/model")).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses provider.prices with a custom endpoint, and over the catalog without one", async () => {
    const fetchMock = stubFetch(() => Response.json({ result: [catalogEntry] }));
    const prices = { "@cf/test/model": { inputPerMillion: 1, outputPerMillion: 2 } };
    await expect(createPriceLookup({ ...workers, endpoint: "https://gateway.test/workers-ai", prices })("@cf/test/model")).resolves.toBe(
      prices["@cf/test/model"],
    );
    await expect(createPriceLookup({ ...workers, prices })("@cf/test/model")).resolves.toBe(prices["@cf/test/model"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never calls the catalog for Anthropic", async () => {
    const fetchMock = stubFetch(() => Response.json({ result: [catalogEntry] }));
    const anthropic: CatalogProviderConfig = {
      kind: "anthropic",
      apiKey: "k",
      model: "claude-test",
      maxTokens: 8192,
      batchInputTokenBudget: 4000,
    };
    await expect(createPriceLookup(anthropic)("claude-test")).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a catalog failure through onError and resolves undefined", async () => {
    stubFetch(() => new Response("no", { status: 500 }));
    const onError = vi.fn();
    await expect(createPriceLookup(workers, onError)("@cf/test/model")).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(
      "@cf/test/model",
      expect.objectContaining({ message: "the Workers AI model catalog returned HTTP 500" }),
    );
  });
});

describe("createTranslator", () => {
  const ok = () => Response.json({ result: { response: "ok" } });

  it("sends the locale's model, per-model params and its enable_thinking to the default Workers AI URL", async () => {
    const fetchMock = stubFetch(ok);
    const provider: CatalogProviderConfig = {
      ...workers,
      model: { default: "@cf/a", "ja-JP": { model: "@cf/b", enable_thinking: false } },
      params: { "@cf/b": { top_p: 0.9 } },
    };
    await expect(createTranslator(provider, "ja-JP").translate("sys", "user")).resolves.toBe("ok");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/b");
    expect(init?.headers).toEqual({ Authorization: "Bearer SECRET", "Content-Type": "application/json" });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      top_p: 0.9,
      chat_template_kwargs: { enable_thinking: false },
      max_tokens: 8192,
    });
    await createTranslator(provider, "pt-BR").translate("sys", "user");
    expect(fetchMock.mock.calls[1]![0]).toBe("https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/a");
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).not.toHaveProperty("chat_template_kwargs");
  });

  it("posts to a custom endpoint verbatim", async () => {
    const fetchMock = stubFetch(ok);
    await createTranslator({ ...workers, endpoint: "https://gateway.test/workers-ai" }, "pt-BR").translate("sys", "user");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://gateway.test/workers-ai");
  });

  it("calls Anthropic with the API key and the locale's model", async () => {
    const fetchMock = stubFetch(() => Response.json({ content: [{ type: "text", text: "ok" }] }));
    const anthropic: CatalogProviderConfig = {
      kind: "anthropic",
      apiKey: "k",
      model: { default: "claude-a", "pt-BR": "claude-b" },
      maxTokens: 1024,
      batchInputTokenBudget: 4000,
    };
    await expect(createTranslator(anthropic, "pt-BR").translate("sys", "user")).resolves.toBe("ok");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init?.headers).toMatchObject({ "x-api-key": "k" });
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "claude-b", max_tokens: 1024 });
  });
});
