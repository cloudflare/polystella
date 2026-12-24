import { Validator } from "@seriousme/openapi-schema-validator";
import { describe, expect, it } from "vitest";

import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { sqlite } from "../src/node/index.js";

async function served(): Promise<Record<string, unknown>> {
  const app = createConstellation({ db: sqlite(), snapshots: memorySnapshots(), admins: [], identity: async () => null, log: () => {} });
  const response = await app.fetch(new Request("https://constellation.test/api/v1/openapi.json"));
  return (await response.json()) as Record<string, unknown>;
}

/** Every `enum` of a property called `code`, anywhere in the document. */
const closedCodes = (node: unknown): unknown[] =>
  typeof node !== "object" || node === null
    ? []
    : Object.entries(node).flatMap(([key, value]) =>
        key === "code" && typeof value === "object" && value !== null && "enum" in value ? [value] : closedCodes(value),
      );

describe("the OpenAPI document", () => {
  // `pnpm --filter @cloudflare/polystella-constellation openapi` renews the file.
  it("is openapi.json; a changed document needs a new API_VERSION, then `pnpm --filter @cloudflare/polystella-constellation openapi`", async () => {
    await expect(`${JSON.stringify(await served(), null, 2)}\n`).toMatchFileSnapshot("../openapi.json");
  });

  it("is a valid OpenAPI 3.1 document whose references all resolve", async () => {
    const validator = new Validator();
    expect(await validator.validate(await served())).toEqual({ valid: true });
    expect(validator.version).toBe("3.1");
    expect(() => validator.resolveRefs()).not.toThrow();
  });

  it("closes no list of codes, which would break clients on a new one", async () => {
    expect(closedCodes(await served())).toEqual([]);
  });
});
