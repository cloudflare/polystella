// The part of the Workers runtime that durable-object.ts uses, so the package doesn't depend on @cloudflare/workers-types. An app has
// the real types from Wrangler: the published declarations refer to them and leave this file out.
interface DurableObjectStorage {
  get(key: string): Promise<unknown>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

declare module "cloudflare:workers" {
  export abstract class DurableObject<Env> {
    constructor(ctx: { storage: DurableObjectStorage }, env: Env);
    protected ctx: { storage: DurableObjectStorage };
    protected env: Env;
    alarm?(): void | Promise<void>;
  }
  export function waitUntil(promise: Promise<unknown>): void;
}
