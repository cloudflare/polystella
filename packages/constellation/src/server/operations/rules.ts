import * as z from "zod";
import { json } from "../http.js";
import { ruleLayers } from "../overview.js";
import { ID } from "../parse.js";
import { EXAMPLES } from "./examples.js";
import { defineOperation, errorAnswer, refusals } from "./operation.js";
import { describes } from "./schemas.js";

export const ruleOperations = [
  defineOperation({
    id: "getRuleOverrides",
    method: "GET",
    path: "/api/rules/{rule}/overrides",
    params: { rule: ID },
    summary: "List the layers with their own version of a rule",
    description: "In every project, also in what is left of deleted ones.",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: {
        description: "The layers with their own version of the rule, as project:source:locale, with the drafts applied.",
        schema: describes<{ layers: Awaited<ReturnType<typeof ruleLayers>> }>()(z.object({ layers: z.array(z.string()) })),
        example: EXAMPLES.ruleOverrides,
      },
      ...refusals("SIGN_IN_REQUIRED", "RULE_NOT_FOUND"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ params }, { db }) => json({ layers: await ruleLayers(db, params.rule) }),
  }),
];
