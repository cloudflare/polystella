import * as z from "zod";
import { json } from "../http.js";
import { type WorkspaceSummary, workspaceSummary } from "../overview.js";
import { EXAMPLES } from "./examples.js";
import { defineOperation, errorAnswer, refusals } from "./operation.js";
import { contentSource, describes, marks, project, sourcesWithEntries } from "./schemas.js";

const summary = describes<WorkspaceSummary>()(
  z
    .object({
      ...marks,
      me: z.object({ email: z.string(), name: z.string(), admin: z.boolean() }).describe("Whoever asks."),
      projects: z
        .array(project.omit({ sources: true }).extend({ sources: z.array(contentSource.pick({ id: true, name: true })) }))
        .describe("With the drafts of projects applied."),
      sourcesWithEntries,
    })
    .meta({ id: "WorkspaceSummary" }),
);

export const workspaceOperations = [
  defineOperation({
    id: "getWorkspace",
    method: "GET",
    path: "/api/workspace",
    params: {},
    summary: "Get what every screen starts with",
    description:
      "The projects, and a mark for each layer that tells whether a glossary loaded before is still current. Says nothing about other people, grants, service accounts, releases or activity.",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The workspace.", schema: summary, example: EXAMPLES.workspace },
      ...refusals("SIGN_IN_REQUIRED"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ me }, { db, isAdmin }) => json(await workspaceSummary(db, me, isAdmin(me.email))),
  }),
];
