import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The first is the default. List prices per million tokens on 2026-12-24, yours to check (Haiku's is for prompts up to
 * 100,000 tokens): https://platform.claude.com/docs/en/about-claude/pricing
 * The cap is above the 8192 default because thinking counts as output, so a large text can need more.
 */
export const anthropicModels: DeploymentModels = {
  available: [
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", price: { inputPerMillion: 2, outputPerMillion: 10 } },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", price: { inputPerMillion: 0.1, outputPerMillion: 0.5 } },
  ],
  limits: { maxTokens: 16384 },
};
