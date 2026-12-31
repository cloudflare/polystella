import * as z from "zod";
import { type DraftList, type FullDraft, draftList, fullDraft } from "../drafts.js";
import { json } from "../http.js";
import { refusal } from "../refusals.js";
import { EXAMPLES } from "./examples.js";
import { defineOperation, errorAnswer, refusals } from "./operation.js";
import { changeFields, describes, scope, version } from "./schemas.js";

const list = describes<DraftList>()(
  z
    .object({
      layers: z.array(
        z.object({
          scope,
          by: z.array(z.string()).describe("Who changed something here, most changes first."),
          drafts: z.array(z.tuple([z.string(), version])).describe("Each draft's ref and version, oldest first."),
          conflicts: z.array(z.string()).describe("Refs that someone published over since they were drafted."),
        }),
      ),
    })
    .meta({ id: "DraftList" }),
);

const full = describes<FullDraft>()(
  z
    .object({
      draft: z.object({ ...changeFields, version }),
      overrides: scope.nullable().describe("The layer whose entry a new one overrides, or null."),
    })
    .meta({ id: "FullDraft" }),
);

export const draftOperations = [
  defineOperation({
    id: "getDraftList",
    method: "GET",
    path: "/api/drafts",
    params: {},
    summary: "List every draft by layer, without what it says",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The drafts by layer.", schema: list, example: EXAMPLES.draftList },
      ...refusals("SIGN_IN_REQUIRED"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async (_asked, { db }) => json(await draftList(db)),
  }),
  defineOperation({
    id: "getDraft",
    method: "GET",
    path: "/api/drafts/{ref}",
    params: { ref: /^[^/]+$/ },
    paramDocs: { ref: { description: "The draft's ref, such as term:t2, percent-encoded." } },
    summary: "Get one draft",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The draft.", schema: full, example: EXAMPLES.draft },
      ...refusals("INVALID_REQUEST", "SIGN_IN_REQUIRED", "DRAFT_NOT_FOUND"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ params }, { db }) => {
      let ref: string;
      try {
        ref = decodeURIComponent(params.ref);
      } catch {
        throw refusal("INVALID_REQUEST", "The draft's name in the address is broken");
      }
      const found = await fullDraft(db, ref);
      if (!found) throw refusal("DRAFT_NOT_FOUND", "This draft is no longer there.");
      return json(found);
    },
  }),
];
