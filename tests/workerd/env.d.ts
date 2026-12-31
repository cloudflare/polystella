declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    SNAPSHOTS: R2Bucket;
  }
}

// The clients vitest.workerd.config.ts generates.
declare module "generated-constellation-client" {
  export const createClient: import("../../packages/constellation/tests/scenarios/client-types.js").CreateClient;
  export const ApiError: import("../../packages/constellation/tests/scenarios/client.js").GeneratedClient["ApiError"];
}
declare module "generated-constellation-client-503" {
  export * from "generated-constellation-client";
}
