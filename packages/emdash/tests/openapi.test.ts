import type { RouteContext } from "emdash";
import { describe, expect, it } from "vitest";

import { POLYSTELLA_API_BASE } from "../src/contracts.js";
import { createOpenApiDocument } from "../src/openapi.js";
import { REST_OPERATIONS } from "../src/operations.js";
import { createPluginRoutes } from "../src/server/routes/routes.js";
import { context, createKv, createStorage, dependencies, options, route } from "./route-fixtures.js";

const operations = Object.entries(REST_OPERATIONS);

function keysDeep(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)]);
}

describe("OpenAPI document", () => {
  const document = createOpenApiDocument();

  it("is OpenAPI 3.1 with one POST path per REST operation", () => {
    expect(document.openapi).toBe("3.1.0");
    expect(Object.keys(document.paths).sort()).toEqual(operations.map(([, { route: name }]) => `${POLYSTELLA_API_BASE}/${name}`).sort());
    for (const [operationId, { route: name }] of operations) {
      const path = document.paths[`${POLYSTELLA_API_BASE}/${name}`];
      expect(path).toMatchObject({ post: { operationId, requestBody: { required: true } } });
      expect(Object.keys(path as object)).toEqual(["post"]);
    }
  });

  it("requires a bearer token for every operation", () => {
    expect(document.security).toEqual([{ bearerAuth: [] }]);
    expect(document.components).toMatchObject({ securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } });
  });

  it("has no $schema key anywhere", () => {
    expect(keysDeep(JSON.parse(JSON.stringify(document)))).not.toContain("$schema");
  });

  it("lists servers only when given a server URL", () => {
    expect(document).not.toHaveProperty("servers");
    expect(createOpenApiDocument({ serverUrl: undefined })).not.toHaveProperty("servers");
    expect(createOpenApiDocument({ serverUrl: "https://example.com" }).servers).toEqual([{ url: "https://example.com" }]);
  });
});

describe("REST operations match the real routes", () => {
  const routes = createPluginRoutes(options(), dependencies());

  it.each(operations)("%s", (_operationId, operation) => {
    const methods = route(routes, operation.route).methods ?? [];
    expect(methods).toContain("POST");
    expect(methods.includes("GET")).toBe("readOnly" in operation && operation.readOnly === true);
  });

  it("serves the document for the request's origin as raw JSON", async () => {
    const routeContext: RouteContext = context(
      {},
      createKv(),
      { jobs: createStorage(), results: createStorage() },
      "user-1",
      "https://site.test:8443/x?y=1",
    );
    const response = await route(routes, "openapi").handler(routeContext);
    expect(route(routes, "openapi")).toMatchObject({ methods: ["GET"], response: "raw" });
    expect(response).toMatchObject({ status: 200, body: { kind: "text" } });
    const headers =
      typeof response === "object" && response !== null && "headers" in response
        ? new Headers(response.headers as HeadersInit)
        : new Headers();
    expect(headers.get("content-type")).toContain("application/json");
    const body = typeof response === "object" && response !== null && "body" in response ? response.body : undefined;
    const value = typeof body === "object" && body !== null && "value" in body ? body.value : undefined;
    expect(typeof value).toBe("string");
    expect(JSON.parse(String(value))).toEqual(createOpenApiDocument({ serverUrl: "https://site.test:8443" }));
  });
});
