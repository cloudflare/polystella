declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    SNAPSHOTS: R2Bucket;
    CAPACITY: DurableObjectNamespace<import("./fixture/worker.js").TestCapacity>;
  }
}
