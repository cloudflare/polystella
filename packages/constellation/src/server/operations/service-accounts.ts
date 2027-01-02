import * as z from "zod";
import { ID } from "../parse.js";
import { EXAMPLES } from "./examples.js";
import { BODY_REFUSALS, SAVE_BROKE, defineOperation, errorAnswer, refusals } from "./operation.js";
import { SAVED, accountGrant } from "./overview.js";

const params = { id: ID };
const paramDocs = { id: { description: "The service account's id." } };

const accountFields = {
  name: z.string().max(200),
  grants: z.array(accountGrant).describe("What it may do, and where."),
};

const credentialFields = {
  name: z.string().max(100).describe("What people call it, such as the machine that uses it."),
  expiresAt: z.string().max(40).nullish().describe("A date and time in the future. Left out or null, it never expires."),
};

const madeKey = z
  .object({
    id: z.string().describe("What revokes it."),
    secret: z.string().describe("The key itself. Only this answer ever has it."),
  })
  .meta({ id: "MadeKey" });

/** What people find after a 500: the app keeps only a key's hash, so nobody can look the key up. */
const KEY_LOST = "a key from it may be listed, but nobody can see it any more. Revoke that one and make another.";

/** How admins manage the machines that use the public API. */
export const serviceAccountOperations = [
  defineOperation({
    id: "createServiceAccount",
    method: "POST",
    path: "/api/service-accounts",
    params: {},
    summary: "Create a service account",
    description: "For admins. Sent twice, it makes two.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({ ...accountFields, key: z.object(credentialFields).optional().describe("Makes its first key too.") }),
      example: EXAMPLES.sent.serviceAccount,
    },
    answers: {
      200: {
        description: "It was created. Show the key now: it can't be read again.",
        schema: z.object({ id: z.string(), key: madeKey.optional().describe("Only when one was asked for.") }),
        example: EXAMPLES.madeServiceAccount,
      },
      ...refusals(...BODY_REFUSALS, "ADMINS_ONLY"),
      500: errorAnswer(
        `Something went wrong, before or after it was created. Load the overview: the account may be there, and ${KEY_LOST}`,
      ),
    },
    handle: ({ me, body }, { createServiceAccount }) => createServiceAccount(me, body),
  }),
  defineOperation({
    id: "updateServiceAccount",
    method: "POST",
    path: "/api/service-accounts/{id}",
    params,
    paramDocs,
    summary: "Change a service account, or turn it off or on",
    description: "For admins. Replaces its name and all its grants. The last save wins.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({ ...accountFields, disabled: z.boolean().describe("Refuses all its keys and identities while true.") }),
      example: EXAMPLES.sent.changedServiceAccount,
    },
    answers: { 200: SAVED, ...refusals(...BODY_REFUSALS, "ADMINS_ONLY", "SERVICE_ACCOUNT_NOT_FOUND"), 500: SAVE_BROKE },
    handle: ({ me, params, body }, { updateServiceAccount }) => updateServiceAccount(me, params.id, body),
  }),
  defineOperation({
    id: "addServiceAccountKey",
    method: "POST",
    path: "/api/service-accounts/{id}/keys",
    params,
    paramDocs,
    summary: "Make another key for a service account",
    description: "For admins. Earlier keys keep working until someone revokes them. Sent twice, it makes two.",
    audience: "workspace",
    signIn: "person",
    body: { schema: z.object(credentialFields), example: EXAMPLES.sent.key },
    answers: {
      200: { description: "The key. Show it now: it can't be read again.", schema: madeKey, example: EXAMPLES.madeKey },
      ...refusals(...BODY_REFUSALS, "ADMINS_ONLY", "SERVICE_ACCOUNT_NOT_FOUND"),
      500: errorAnswer(`Something went wrong, before or after it was made. Load the overview: ${KEY_LOST}`),
    },
    handle: ({ me, params, body }, { addServiceAccountKey }) => addServiceAccountKey(me, params.id, body),
  }),
  defineOperation({
    id: "linkMachineIdentity",
    method: "POST",
    path: "/api/service-accounts/{id}/identities",
    params,
    paramDocs,
    summary: "Let a machine identity act as a service account",
    description: "For admins. The installation's own sign-in has to verify the identity, such as an Access service token.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({ ...credentialFields, subject: z.string().max(200).describe("The identity's Client ID.") }),
      example: EXAMPLES.sent.identity,
    },
    answers: {
      200: SAVED,
      ...refusals(...BODY_REFUSALS, "ADMINS_ONLY", "SERVICE_ACCOUNT_NOT_FOUND", "IDENTITY_ALREADY_LINKED"),
      500: SAVE_BROKE,
    },
    handle: ({ me, params, body }, { linkMachineIdentity }) => linkMachineIdentity(me, params.id, body),
  }),
  defineOperation({
    id: "revokeCredential",
    method: "POST",
    path: "/api/service-accounts/{id}/credentials/{credential}/revoke",
    params: { id: ID, credential: ID },
    paramDocs: { ...paramDocs, credential: { description: "The id of the key or linked identity." } },
    summary: "Revoke a key or a linked identity",
    description: "For admins. It stops working at once, for good.",
    audience: "workspace",
    signIn: "person",
    body: { schema: z.object({}), example: {} },
    answers: {
      200: SAVED,
      ...refusals(...BODY_REFUSALS, "ADMINS_ONLY", "SERVICE_ACCOUNT_NOT_FOUND", "CREDENTIAL_NOT_FOUND", "CREDENTIAL_REVOKED"),
      500: SAVE_BROKE,
    },
    handle: ({ me, params }, { revokeCredential }) => revokeCredential(me, params.id, params.credential),
  }),
];
