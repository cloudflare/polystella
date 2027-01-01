import * as z from "zod";
import { type OpenedRequest, openedRequest } from "../drafts.js";
import { json } from "../http.js";
import { ID } from "../parse.js";
import { EXAMPLES } from "./examples.js";
import { defineOperation, errorAnswer, refusals } from "./operation.js";
import { changeFields, describes, requestFields } from "./schemas.js";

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

/** How people read a request, and how a service account asks people to publish changes. */
export const requestOperations = [
  defineOperation({
    id: "getRequest",
    method: "GET",
    path: "/api/requests/{id}",
    params: { id: ID },
    paramDocs: { id: { description: "The request's id." } },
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
      400: errorAnswer("The body or an entry isn't valid, or nothing would change."),
      401: NO_ACCOUNT,
      403: errorAnswer("The service account can't draft one of the entries."),
      409: errorAnswer("Someone published while this was being saved."),
      413: errorAnswer("The changes are too big for one request."),
      415: errorAnswer("Send the body as application/json."),
      429: errorAnswer("The service account has too many requests that are pending or less than an hour old."),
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
      404: errorAnswer("The service account has no such request."),
      ...refusals("REQUEST_CLOSED"),
      500: BROKE,
    },
    handle: ({ caller, params }, { withdrawRequest }) => withdrawRequest(caller, params.id),
  }),
];
