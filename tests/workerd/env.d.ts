declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    SNAPSHOTS: R2Bucket;
  }
}
