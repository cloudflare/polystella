import { z } from "zod";

import packageManifest from "../package.json" with { type: "json" };
import { POLYSTELLA_API_BASE } from "./contracts.js";
import { REST_OPERATIONS } from "./operations.js";

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: { title: string; version: string; description: string };
  servers?: Array<{ url: string }>;
  security: Array<Record<string, string[]>>;
  paths: Record<string, unknown>;
  components: Record<string, unknown>;
}

/** The inline JSON Schema OpenAPI 3.1 accepts, without the `$schema` marker. */
function jsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io, target: "draft-2020-12", unrepresentable: "any" });
  return rest;
}

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } },
});

/** OpenAPI 3.1 for the REST contract, built from the same schemas the MCP tools use. */
export function createOpenApiDocument({ serverUrl }: { serverUrl?: string | undefined } = {}): OpenApiDocument {
  const readOnlyRoutes = Object.values(REST_OPERATIONS)
    .filter((operation) => "readOnly" in operation)
    .map(({ route }) => route);
  const paths = Object.fromEntries(
    Object.entries(REST_OPERATIONS).map(([operationId, operation]) => [
      `${POLYSTELLA_API_BASE}/${operation.route}`,
      {
        post: {
          operationId,
          summary: operation.summary,
          description: `Needs an EmDash user with the ${operation.role} role.`,
          requestBody: { required: true, content: { "application/json": { schema: jsonSchema(operation.input, "input") } } },
          responses: {
            "200": {
              description: "Success",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { success: { const: true }, data: jsonSchema(operation.output, "output") },
                    required: ["success", "data"],
                  },
                },
              },
            },
            "4XX": errorResponse("The request was refused: invalid input, no permission, not found, or a conflict."),
            "5XX": errorResponse("The server failed to run the operation."),
          },
        },
      },
    ]),
  );
  return {
    openapi: "3.1.0",
    info: {
      title: "PolyStella for EmDash",
      version: packageManifest.version,
      description: `Translation batch jobs, UI-string catalogs and collection policy. Send a personal access token (ec_pat_…) with the admin scope as a Bearer token. ${readOnlyRoutes.join(", ")} also accept GET with the fields as query parameters. Responses are wrapped in EmDash's { success, data } envelope.`,
    },
    ...(serverUrl === undefined ? {} : { servers: [{ url: serverUrl }] }),
    security: [{ bearerAuth: [] }],
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
      schemas: {
        ErrorEnvelope: {
          type: "object",
          properties: {
            success: { const: false },
            error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"] },
          },
          required: ["success", "error"],
        },
      },
    },
  };
}
