import { builtInFormats } from "@cloudflare/polystella-constellation";
import { access, d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import {
  type Constellation,
  type Identity,
  type TranslatorFactory,
  createConstellation,
  devIdentity,
} from "@cloudflare/polystella-constellation/server";
import { type WorkersAIBindingRun, createWorkersAIBindingTranslator } from "@cloudflare/polystella-core/providers";
import { waitUntil } from "cloudflare:workers";
import { plainTextDoNotTranslate } from "./example-format.js";
import { workersAIModels } from "./models.js";

interface Env {
  DB: D1Database;
  SNAPSHOTS: R2Bucket;
  ACCESS_TEAM_DOMAIN: string;
  /** Comma-separated AUD tags: the app's Access application, plus the machine paths' one if they have their own. */
  ACCESS_AUD?: string;
  /** Comma-separated emails that publish everywhere and manage people. */
  ADMINS?: string;
  /** Set in .dev.vars to be signed in as this email under `wrangler dev`. */
  DEV_EMAIL?: string;
  /** "workers-ai" turns translation on, with the `AI` binding. */
  AI_PROVIDER?: string;
  AI?: { run: WorkersAIBindingRun; models(params: { search: string }): Promise<unknown> };
}

/** Off with neither `AI_PROVIDER` nor the `AI` binding. One without the other, `/ready` answers 503 and logs why. */
function translator({ AI, AI_PROVIDER }: Env): TranslatorFactory | undefined {
  const provider = AI_PROVIDER?.trim();
  if (!provider && !AI) return undefined;
  // Constellation never logs a factory's message, so it is printed here: setting names only, never a value.
  const missing = (message: string): never => {
    console.error(message);
    throw new Error(message);
  };
  return (modelId, limits) => {
    if (provider !== "workers-ai")
      return missing(`Set AI_PROVIDER to "workers-ai" in wrangler.jsonc${AI ? ", or remove the AI binding" : ""}`);
    if (!AI) return missing('AI_PROVIDER is set, so add the "ai" binding named AI to wrangler.jsonc');
    return createWorkersAIBindingTranslator({ modelId, ...limits, run: (model, input) => AI.run(model, input) });
  };
}

function identity(env: Env): Identity {
  const audience = (env.ACCESS_AUD ?? "")
    .split(",")
    .map((aud) => aud.trim())
    .filter(Boolean);
  const signedIn = access({ teamDomain: env.ACCESS_TEAM_DOMAIN, audience });
  if (!env.DEV_EMAIL) return signedIn;
  const developer = devIdentity({ email: env.DEV_EMAIL });
  // Only localhost skips Access, so a DEV_EMAIL that reaches production signs nobody in. Locally it trusts anyone who can
  // reach the dev server: don't combine it with `wrangler dev --ip`, tunnels or service bindings.
  return (request) => (new URL(request.url).hostname === "localhost" ? developer(request) : signedIn(request));
}

let app: Constellation | undefined;

export default {
  fetch(request, env) {
    app ??= createConstellation({
      db: d1(env.DB),
      snapshots: r2(env.SNAPSHOTS),
      identity: identity(env),
      admins: (env.ADMINS ?? "")
        .split(",")
        .map((email) => email.trim())
        .filter(Boolean),
      formats: [...builtInFormats, plainTextDoNotTranslate],
      models: workersAIModels,
      modelPrices: env.AI && { workersAI: { binding: env.AI } },
      translator: translator(env),
      waitUntil,
      // What one D1 database holds on the Workers Free plan. On Workers Paid, set 10_000_000_000.
      maxDatabaseBytes: 500_000_000,
    });
    return app.fetch(request);
  },
} satisfies ExportedHandler<Env>;
