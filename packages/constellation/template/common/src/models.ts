import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The first is the default. List prices per million tokens on 2026-12-24, yours to check: https://developers.cloudflare.com/workers-ai/platform/pricing/
 * The cap is above the 8192 default because reasoning counts as output. Llama 3.3's prompt and reply share 24,000
 * tokens, so a long prompt leaves it less.
 */
export const workersAIModels: DeploymentModels = {
  available: [
    { id: "@cf/openai/gpt-oss-120b", label: "GPT OSS 120B", price: { inputPerMillion: 0.35, outputPerMillion: 0.75 } },
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B", price: { inputPerMillion: 0.293, outputPerMillion: 2.253 } },
  ],
  limits: { maxTokens: 16384 },
};
