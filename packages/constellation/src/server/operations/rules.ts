import * as z from "zod";
import { json } from "../http.js";
import { ruleLayers } from "../overview.js";
import { ID } from "../parse.js";
import { defineOperation, errorAnswer } from "./operation.js";

export const ruleOperations = [
  defineOperation({
    id: "getRuleOverrides",
    method: "GET",
    path: "/api/rules/{rule}/overrides",
    params: { rule: ID },
    summary: "List the layers with their own version of a rule",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: {
        description: "The layers with their own version of the rule, as project:source:locale, with the drafts applied.",
        schema: z.object({ layers: z.array(z.string()) }),
      },
      401: errorAnswer("Nobody is signed in."),
      404: errorAnswer("No such rule."),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ params }, { db }) => json({ layers: await ruleLayers(db, params.rule) }),
  }),
];
