import * as z from "zod";
import { HEADLINES_AT_ONCE } from "../../labels.js";
import { type DraftList, type FullDraft, type Headline, draftList, fullDraft, headlines } from "../drafts.js";
import type { EntriesAnswer } from "../handler.js";
import { json } from "../http.js";
import { HttpError, REF, string } from "../parse.js";
import { refusal } from "../refusals.js";
import { EXAMPLES } from "./examples.js";
import { BODY_REFUSALS, SAVE_BROKE, defineOperation, entryRefusals, errorAnswer, refusalSchema, refusals } from "./operation.js";
import { SAVED } from "./overview.js";
import { changeFields, describes, entity, marks, placedDraft, scope, seenDraft, version } from "./schemas.js";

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

const savedEntries = describes<EntriesAnswer>()(
  z
    .object({
      ...marks,
      drafts: z.array(placedDraft).describe("The entries that have a draft now."),
      gone: z
        .array(z.object({ ref: z.string(), published: entity.nullable() }))
        .describe("The entries without a draft, with what is published, or null when nothing is."),
      sourcesWithEntries: z
        .record(z.string(), z.boolean())
        .describe("By project:source, whether each content source these entries are in has entries of its own."),
    })
    .meta({ id: "SavedEntries" }),
);

const headline = describes<Headline>()(
  z
    .object({
      ref: z.string(),
      version,
      kind: z.string().describe("What the draft does, in words, such as New term."),
      title: z.string().describe("What it changes, in words, cut off when it is long."),
      by: z.string(),
      at: z.string(),
    })
    .meta({ id: "Headline" }),
);

// The app compares it with the entry as it is now, and checks nothing else about it.
const base = z.unknown().describe("The entry as the person saw it, drafted or published, or null when there was none.");

const CONFLICT = refusals("ENTRIES_CHANGED", "CHANGED_MEANWHILE")[409];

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
    params: { ref: REF },
    paramDocs: { ref: { description: "The draft's ref, such as term:t2." } },
    summary: "Get one draft",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The draft.", schema: full, example: EXAMPLES.draft },
      ...refusals("SIGN_IN_REQUIRED", "DRAFT_NOT_FOUND"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ params }, { db }) => {
      const found = await fullDraft(db, params.ref);
      if (!found) throw refusal("DRAFT_NOT_FOUND", "This draft is no longer there.");
      return json(found);
    },
  }),
  defineOperation({
    id: "saveDrafts",
    method: "POST",
    path: "/api/drafts",
    params: {},
    summary: "Draft entries, or drop their drafts",
    description:
      "Saves all of them or none. An entry that someone else changed since the person saw it isn't replaced: then nothing is saved, unless it already says the same. Saving what is published drops the draft.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        items: z
          .array(
            z.union([
              z.object({ after: entity, base }),
              z.object({ ref: z.string().max(300).describe("The entry to delete."), after: z.null(), base }),
            ]),
          )
          .min(1)
          .max(5000),
      }),
      example: EXAMPLES.sent.saveDrafts,
    },
    answers: {
      200: { description: "They were saved. The answer is about these entries only.", schema: savedEntries, example: EXAMPLES.savedDrafts },
      ...refusals(...BODY_REFUSALS, ...entryRefusals(400), "ENTRY_NOT_FOUND", "DRAFTS_FULL"),
      409: {
        description: CONFLICT?.description ?? "",
        schema: z.union([
          z.object({ ...refusalSchema(["ENTRIES_CHANGED"]).shape, ...savedEntries.shape }),
          refusalSchema(["CHANGED_MEANWHILE"]),
        ]),
        example: EXAMPLES.entriesChanged,
      },
      500: SAVE_BROKE,
    },
    handle: ({ me, body }, { saveDrafts }) => saveDrafts(me, body),
  }),
  defineOperation({
    id: "discardDrafts",
    method: "POST",
    path: "/api/drafts/discard",
    params: {},
    summary: "Discard drafts",
    description: "Discards all of them or none. One that is already gone counts as discarded.",
    audience: "workspace",
    signIn: "person",
    body: { schema: z.object({ drafts: z.array(seenDraft) }), example: EXAMPLES.sent.drafts },
    answers: { 200: SAVED, ...refusals(...BODY_REFUSALS, "DRAFTS_CHANGED"), 500: SAVE_BROKE },
    handle: ({ me, body }, { discardDrafts }) => discardDrafts(me, body),
  }),
  defineOperation({
    id: "getDraftHeadlines",
    method: "POST",
    path: "/api/drafts/headlines",
    params: {},
    summary: "Get what a list calls some drafts",
    description: "Stores nothing. Drafts that are gone are left out.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({ refs: z.array(z.string().max(300)).min(1).max(HEADLINES_AT_ONCE) }),
      example: EXAMPLES.sent.headlines,
    },
    answers: {
      200: { description: "The headlines.", schema: z.object({ headlines: z.array(headline) }), example: EXAMPLES.headlines },
      ...refusals(...BODY_REFUSALS),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ body }, { db }) => {
      const refs: unknown[] = Array.isArray(body.refs) ? body.refs : [];
      if (refs.length === 0 || refs.length > HEADLINES_AT_ONCE) throw new HttpError(400, `Send between 1 and ${HEADLINES_AT_ONCE} refs`);
      return json({
        headlines: await headlines(
          db,
          refs.map((ref, i) => string(ref, `refs[${i}]`, 300)),
        ),
      });
    },
  }),
];
