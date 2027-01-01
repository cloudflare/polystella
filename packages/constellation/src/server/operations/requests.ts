import * as z from "zod";
import { type OpenedRequest, openedRequest } from "../drafts.js";
import { json } from "../http.js";
import { ID } from "../parse.js";
import { EXAMPLES } from "./examples.js";
import { BODY_REFUSALS, SAVE_BROKE, defineOperation, entryRefusals, errorAnswer, refusals } from "./operation.js";
import { SAVED } from "./overview.js";
import { changeFields, describes, movePins, note, requestFields, seenDraft } from "./schemas.js";

const entry = z.looseObject({ kind: z.string(), value: z.looseObject({}) });

const answered = (status: "pending" | "withdrawn") => z.object({ id: z.string(), status: z.literal(status) });

const NO_ACCOUNT = errorAnswer("No valid service account key or machine identity.");
const BROKE = errorAnswer("Something went wrong.");

const opened = describes<OpenedRequest>()(
  z
    .object({
      ...requestFields,
      changes: z.array(
        z.object({
          ...changeFields,
          kind: z.string().describe("What it does, in words, such as New term."),
          title: z.string().describe("What it changes, in words: a term, or a rule's name."),
        }),
      ),
    })
    .meta({ id: "OpenedRequest" }),
);

const requestParam = { id: { description: "The request's id." } };

/** How people read, make and close requests, and how a service account asks people to publish changes. */
export const requestOperations = [
  defineOperation({
    id: "getRequest",
    method: "GET",
    path: "/api/requests/{id}",
    params: { id: ID },
    paramDocs: requestParam,
    summary: "Get an approval request with its changes",
    description: "Pending or closed: status says which. Only a pending one can be approved, returned or withdrawn.",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The request.", schema: opened, example: EXAMPLES.request },
      ...refusals("SIGN_IN_REQUIRED", "REQUEST_NOT_FOUND"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ params }, { db }) => json(await openedRequest(db, params.id)),
  }),
  defineOperation({
    id: "askApproval",
    method: "POST",
    path: "/api/requests",
    params: {},
    summary: "Ask someone to publish drafts",
    description: "The drafts leave the shared draft and wait in the approval request.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        drafts: z.array(seenDraft).min(1),
        note: note.optional().describe("What the people who approve it should know."),
      }),
      example: EXAMPLES.sent.askApproval,
    },
    answers: { 200: SAVED, ...refusals(...BODY_REFUSALS, "DRAFTS_CHANGED", "CHANGED_MEANWHILE"), 500: SAVE_BROKE },
    handle: ({ me, body }, { askApproval }) => askApproval(me, body),
  }),
  defineOperation({
    id: "approveRequest",
    method: "POST",
    path: "/api/requests/{id}/approve",
    params: { id: ID },
    paramDocs: requestParam,
    summary: "Approve a request, which publishes its changes",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        note: note.optional().describe("The release note. Empty or left out, it is the request's own."),
        confirm: z
          .string()
          .max(100)
          .optional()
          .describe("The confirm of the preview the person saw. Left out, it has to publish what it did when it was asked for."),
        movePins,
      }),
      example: EXAMPLES.sent.approve,
    },
    answers: {
      200: SAVED,
      ...refusals(
        ...BODY_REFUSALS,
        "PUBLISH_NOT_ALLOWED",
        "PIN_NOT_ALLOWED",
        "REQUEST_NOT_FOUND",
        "REQUEST_CLOSED",
        ...entryRefusals(409),
        "REQUEST_OUTDATED",
        "PUBLISHED_OVER",
        "REMOVAL_BLOCKED",
        "CHANGED_MEANWHILE",
      ),
      500: SAVE_BROKE,
    },
    handle: ({ me, params, body }, { settleRequest }) => settleRequest(me, params.id, "approve", body),
  }),
  defineOperation({
    id: "returnRequest",
    method: "POST",
    path: "/api/requests/{id}/return",
    params: { id: ID },
    paramDocs: requestParam,
    summary: "Send a request back for changes",
    description: "Its changes become drafts again, under any newer edit of the same entry. A service account's request only closes.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({ comment: note.optional().describe("What has to change.") }),
      example: EXAMPLES.sent.return,
    },
    answers: {
      200: SAVED,
      ...refusals(...BODY_REFUSALS, "PUBLISH_NOT_ALLOWED", "REQUEST_NOT_FOUND", "REQUEST_CLOSED", "CHANGED_MEANWHILE", "DRAFTS_FULL"),
      500: SAVE_BROKE,
    },
    handle: ({ me, params, body }, { settleRequest }) => settleRequest(me, params.id, "return", body),
  }),
  defineOperation({
    id: "withdrawRequest",
    method: "POST",
    path: "/api/requests/{id}/withdraw",
    params: { id: ID },
    paramDocs: requestParam,
    summary: "Withdraw a request of one's own",
    description: "Its changes become drafts again, under any newer edit of the same entry.",
    audience: "workspace",
    signIn: "person",
    body: { schema: z.object({}), example: {} },
    answers: {
      200: SAVED,
      ...refusals(...BODY_REFUSALS, "NOT_YOUR_REQUEST", "REQUEST_NOT_FOUND", "REQUEST_CLOSED", "CHANGED_MEANWHILE", "DRAFTS_FULL"),
      500: SAVE_BROKE,
    },
    handle: ({ me, params, body }, { settleRequest }) => settleRequest(me, params.id, "withdraw", body),
  }),
  defineOperation({
    id: "createServiceAccountRequest",
    method: "POST",
    path: "/api/v1/requests",
    params: {},
    summary: "Ask people to publish glossary changes",
    description: "Needs glossary:draft on the layer of every entry. The changes never become drafts.",
    audience: "undocumented",
    signIn: "serviceAccount",
    body: {
      schema: z.object({
        items: z
          .array(z.union([z.object({ after: entry }), z.object({ ref: z.string(), after: z.null() })]))
          .min(1)
          .max(5000)
          .describe("Each an entry to save, or the ref of one to delete."),
        note: z.string().max(2000).optional().describe("What the people who approve it should know."),
      }),
    },
    answers: {
      200: { description: "The request waits for approval.", schema: answered("pending") },
      401: NO_ACCOUNT,
      ...refusals(
        "INVALID_REQUEST",
        ...entryRefusals(400),
        "DRAFT_NOT_ALLOWED",
        "CHANGED_MEANWHILE",
        "REQUEST_TOO_LARGE",
        "UNSUPPORTED_MEDIA_TYPE",
        "TOO_MANY_REQUESTS",
      ),
      500: BROKE,
    },
    handle: ({ caller, body }, { requestChanges }) => requestChanges(caller, body),
  }),
  defineOperation({
    id: "withdrawServiceAccountRequest",
    method: "POST",
    path: "/api/v1/requests/{id}/withdraw",
    params: { id: ID },
    summary: "Withdraw a request of the service account",
    audience: "undocumented",
    signIn: "serviceAccount",
    body: "none",
    answers: {
      200: { description: "The request is withdrawn.", schema: answered("withdrawn") },
      401: NO_ACCOUNT,
      // The same for another's request, so that it tells nothing about it.
      ...refusals("REQUEST_NOT_FOUND", "REQUEST_CLOSED"),
      500: BROKE,
    },
    handle: ({ caller, params }, { withdrawRequest }) => withdrawRequest(caller, params.id),
  }),
];
