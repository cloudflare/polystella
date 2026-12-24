import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The first is the default. A `price` you add here wins over a fetched one.
 * The cap is above the 8192 default because GPT OSS's reasoning counts as output. It is no higher because Llama 3.3's
 * prompt and reply share 24,000 tokens, and a prompt can take about 8,000 of them, or more in Japanese or Chinese.
 */
export const workersAIModels: DeploymentModels = {
  available: [
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B" },
    { id: "@cf/openai/gpt-oss-120b", label: "GPT OSS 120B" },
  ],
  limits: { maxTokens: 12288 },
};
