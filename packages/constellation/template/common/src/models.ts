import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The first is the default. A `price` you add here wins over a fetched one.
 * The cap is above the 8192 default because reasoning counts as output. Llama 3.3's prompt and reply share 24,000
 * tokens, so a long prompt leaves it less.
 */
export const workersAIModels: DeploymentModels = {
  available: [
    { id: "@cf/openai/gpt-oss-120b", label: "GPT OSS 120B" },
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B" },
  ],
  limits: { maxTokens: 16384 },
};
