import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The Workers AI models people may choose for translation, in order. With no model settings, every one is allowed and the
 * first is the default. `price` is the list price in US dollars per million tokens, from
 * https://developers.cloudflare.com/workers-ai/platform/pricing/ on 2026-12-24: check it, and keep it yours. `limits` caps
 * what any setting or request may use; a limit left out takes PolyStella's ceiling.
 */
export const workersAIModels: DeploymentModels = {
  available: [
    { id: "@cf/openai/gpt-oss-120b", label: "GPT OSS 120B", price: { inputPerMillion: 0.35, outputPerMillion: 0.75 } },
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B", price: { inputPerMillion: 0.293, outputPerMillion: 2.253 } },
  ],
  limits: { maxTokens: 8192 },
};
