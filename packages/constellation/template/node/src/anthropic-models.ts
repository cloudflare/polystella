import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The Anthropic models people may choose for translation when `AI_PROVIDER=anthropic`, the first being the default.
 * `price` is the list price in US dollars per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
 * on 2026-12-24: check it, and keep it yours. Haiku's is for prompts up to 100,000 tokens, which PolyStella stays under.
 */
export const anthropicModels: DeploymentModels = {
  available: [
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", price: { inputPerMillion: 2, outputPerMillion: 10 } },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", price: { inputPerMillion: 0.1, outputPerMillion: 0.5 } },
  ],
  limits: { maxTokens: 8192 },
};
