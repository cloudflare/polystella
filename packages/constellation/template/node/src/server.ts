import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import process from "node:process";

import { builtInFormats } from "@cloudflare/polystella-constellation";
import { access } from "@cloudflare/polystella-constellation/cloudflare";
import { fileSnapshots, nodeHandler, sqlite } from "@cloudflare/polystella-constellation/node";
import { type ConstellationOptions, createConstellation, passkeys } from "@cloudflare/polystella-constellation/server";
import { createAnthropicTranslator, createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers";
import { anthropicModels } from "./anthropic-models.ts";
import { plainTextDoNotTranslate } from "./example-format.ts";
import { workersAIModels } from "./models.ts";

const env = process.env;
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const origin = env.ORIGIN || "http://localhost:8787";
const dataDir = env.DATA_DIR || "data";
const admins = (env.ADMINS ?? "")
  .split(",")
  .map((email) => email.trim())
  .filter(Boolean);
if (admins.length === 0) fail("Set ADMINS to the comma-separated emails of the people who publish everywhere and manage people.");

function signIn() {
  const method = env.SIGN_IN || "passkeys";
  if (method === "passkeys") return passkeys({ origin });
  if (method !== "access") return fail(`SIGN_IN must be "passkeys" or "access", not "${method}".`);
  const audience = (env.ACCESS_AUD ?? "")
    .split(",")
    .map((aud) => aud.trim())
    .filter(Boolean);
  if (!env.ACCESS_TEAM_DOMAIN || audience.length === 0) return fail("SIGN_IN=access needs ACCESS_TEAM_DOMAIN and ACCESS_AUD.");
  return access({ teamDomain: env.ACCESS_TEAM_DOMAIN, audience });
}

/** Unset `AI_PROVIDER` leaves translation off. A refusal names the setting, never its value. */
function translation(): Pick<ConstellationOptions, "models" | "modelPrices" | "translator"> | undefined {
  const prices = env.MODEL_PRICES?.trim();
  if (prices && prices !== "models.dev") return fail('MODEL_PRICES must be "models.dev" or unset.');
  /** The provider's id on models.dev, once that is turned on. */
  const modelsDev = (id: string): string[] => (prices ? [id] : []);
  const provider = env.AI_PROVIDER?.trim();
  if (!provider) return undefined;
  const required = (name: string): string => env[name]?.trim() || fail(`AI_PROVIDER=${provider} needs ${name}.`);
  if (provider === "anthropic") {
    const apiKey = required("ANTHROPIC_API_KEY");
    return {
      models: anthropicModels,
      modelPrices: { modelsDev: modelsDev("anthropic") },
      translator: (modelId, limits) => createAnthropicTranslator({ apiKey, modelId, ...limits }),
    };
  }
  if (provider === "workers-ai") {
    const accountId = required("CLOUDFLARE_ACCOUNT_ID");
    const apiToken = required("CLOUDFLARE_API_TOKEN");
    return {
      models: workersAIModels,
      modelPrices: { workersAI: { accountId, apiToken }, modelsDev: modelsDev("cloudflare-workers-ai") },
      translator: (modelId, limits) => createWorkersAIHttpTranslator({ accountId, apiToken, modelId, ...limits }),
    };
  }
  return fail('AI_PROVIDER must be "anthropic" or "workers-ai".');
}

const identity = signIn();
const ai = translation();
mkdirSync(dataDir, { recursive: true });
const app = createConstellation({
  db: sqlite(join(dataDir, "constellation.sqlite")),
  snapshots: fileSnapshots(join(dataDir, "snapshots")),
  identity,
  admins,
  formats: [...builtInFormats, plainTextDoNotTranslate],
  ...ai,
});

const server = createServer(nodeHandler({ app, origin }));
server.listen(Number(env.PORT || 8787), env.HOST || "127.0.0.1", () => {
  const { address, port } = server.address() as AddressInfo;
  console.log(`Constellation is listening on ${address}:${port}. Open ${origin}`);
  if (!ai) console.log("Translation is off. Set AI_PROVIDER to turn it on.");
});
