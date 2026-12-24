import type { DeploymentModels } from "@cloudflare/polystella-constellation";

/**
 * The first is the default. A `price` you add here wins over a fetched one.
 * The cap is above the 8192 default because thinking counts as output, so a large text can need more.
 */
export const anthropicModels: DeploymentModels = {
  available: [
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  ],
  limits: { maxTokens: 16384 },
};
