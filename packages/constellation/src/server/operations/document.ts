import * as z from "zod";
import { json } from "../http.js";
import { defineOperation } from "./operation.js";

export const documentOperations = [
  defineOperation({
    id: "getOpenApiDocument",
    method: "GET",
    path: "/api/v1/openapi.json",
    params: {},
    head: true,
    summary: "Get the API's OpenAPI document",
    description: "Touches no storage, and is the same for every installation.",
    audience: "undocumented",
    signIn: "none",
    answers: {
      200: {
        description: "The document.",
        schema: z.looseObject({
          openapi: z.string(),
          info: z.looseObject({}),
          paths: z.looseObject({}),
          components: z.looseObject({}),
        }),
      },
    },
    handle: async (_asked, { publicDocument }) => json(publicDocument()),
  }),
];
