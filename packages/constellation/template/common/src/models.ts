import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The models people may choose for translation, in order. With no model settings, every one is allowed and the first
 * is the default. Add `price` (US dollars per million tokens) to show list prices on the Models screen. `limits` caps
 * what any setting or request may use; a limit left out takes PolyStella's ceiling. Leave `models` out of your server
 * entry to turn model settings off.
 */
export const models: DeploymentModels = {
  available: [
    { id: "@cf/openai/gpt-oss-120b", label: "GPT OSS 120B" },
    { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B" },
  ],
  limits: { maxTokens: 8192 },
};
