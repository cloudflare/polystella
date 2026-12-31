import * as z from "zod";
import { json } from "../http.js";
import { type WorkspaceSummary, workspaceSummary } from "../overview.js";
import { EXAMPLES } from "./examples.js";
import { defineOperation, errorAnswer, refusals } from "./operation.js";
import { contentSource, describes, marks, project, sourcesWithEntries } from "./schemas.js";

const source = contentSource.pick({ id: true, name: true }).extend({
  locales: z
    .array(z.string())
    .describe(
      "The languages this source is translated into: its own list, or its project's when it has none. These are the configured languages, not what the person may translate, edit or publish.",
    ),
  sourceLocale: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The language this source's content is written in: its own setting, or its project's. Absent when neither is set. A translation that names no language uses the same rule, but with the published settings, so the two can differ while a change is only drafted. This is the configured language, not what the person may translate, edit or publish.",
    ),
});

const summary = describes<WorkspaceSummary>()(
  z
    .object({
      ...marks,
      me: z.object({ email: z.string(), name: z.string(), admin: z.boolean() }).describe("Whoever asks."),
      projects: z
        .array(project.omit({ sources: true }).extend({ sources: z.array(source) }))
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
      "The projects, and a mark for each layer that tells whether a glossary loaded before is still current. Says nothing about other people, grants, service accounts, releases or activity. The languages of a content source are its settings and allow nothing: the server checks every request by itself.",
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
