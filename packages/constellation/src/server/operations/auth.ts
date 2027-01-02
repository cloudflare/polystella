import * as z from "zod";
import type { PasskeyAuth } from "../passkeys.js";
import { EXAMPLES } from "./examples.js";
import {
  type Answer,
  type Asked,
  BODY_REFUSALS,
  type Described,
  type Operation,
  type Refused,
  SAVE_BROKE,
  defineOperation,
  errorAnswer,
  refusals,
} from "./operation.js";
import { SAVED } from "./overview.js";

const base64url = z.string().max(100_000).describe("In base64url.");
const passkeyId = z.object({ type: z.literal("public-key"), id: z.string() });

/** What the browser makes a passkey from, as `PublicKeyCredential.parseCreationOptionsFromJSON` takes it. */
const creationOptions = z
  .object({
    challenge: z.string().describe("Works once, for 5 minutes."),
    rp: z.object({ name: z.string(), id: z.string() }),
    user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }),
    pubKeyCredParams: z.array(z.object({ type: z.literal("public-key"), alg: z.int() })),
    timeout: z.int(),
    attestation: z.string(),
    authenticatorSelection: z.object({ residentKey: z.string(), requireResidentKey: z.boolean(), userVerification: z.string() }),
    excludeCredentials: z.array(passkeyId).describe("The person's passkeys. Empty for a recovery, which replaces them."),
  })
  .meta({ id: "PasskeyCreationOptions" });

/** What the browser asks for a passkey with, as `PublicKeyCredential.parseRequestOptionsFromJSON` takes it. */
const requestOptions = z
  .object({
    challenge: z.string().describe("Works once, for 5 minutes."),
    rpId: z.string(),
    timeout: z.int(),
    userVerification: z.string(),
    allowCredentials: z.array(passkeyId).describe("Always empty: the browser offers every passkey it has for this address."),
  })
  .meta({ id: "PasskeyRequestOptions" });

const token = z.string().max(200).describe("From a sign-in link, after #sign-in=.");
const recovery = z.string().max(200).describe("From an operator's recovery link, after #recover=.");

const SESSION: Answer = {
  description: "The person is signed in, with the session the cookie holds.",
  schema: z.object({ ok: z.literal(true) }),
  example: { ok: true },
  headers: ["Set-Cookie"],
};

const WITHOUT_PASSKEYS = {
  404: errorAnswer("This installation signs people in another way, so it has no such address. Then every method answers this."),
};

const FAILED = errorAnswer("Something went wrong.");

/** What everyone can be refused who sends a body before they are signed in. */
const OPEN_REFUSALS = ["INVALID_REQUEST", "REQUEST_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE"] as const satisfies Refused[];

interface Open extends Pick<Operation, "id" | "path" | "summary" | "description"> {
  body: Described;
  works: Answer;
  refused?: Refused[];
  broke: Answer;
  handle: (auth: PasskeyAuth, asked: Asked) => Promise<Response>;
}

/** A request of someone who isn't signed in yet. It still takes only JSON, which another site's form can't post. */
const open = ({ works, refused = [], broke, handle, ...rest }: Open): Operation =>
  defineOperation({
    ...rest,
    method: "POST",
    params: {},
    audience: "workspace",
    needsPasskeys: true,
    signIn: "none",
    answers: { 200: works, ...WITHOUT_PASSKEYS, ...refusals(...OPEN_REFUSALS, ...refused), 500: broke },
    async handle(asked, { migrated, passkeyAuth }) {
      await migrated();
      return handle(passkeyAuth(), asked);
    },
  });

/** Constellation's own sign-in. */
export const authOperations = [
  defineOperation({
    id: "getSignInStatus",
    method: "GET",
    path: "/api/auth/status",
    params: {},
    summary: "Find out whether anyone has set Constellation up",
    audience: "workspace",
    needsPasskeys: true,
    signIn: "none",
    answers: {
      200: {
        description: "Whether it still has to be set up.",
        schema: z.object({ setup: z.boolean().describe("True until someone has a passkey.") }),
        example: { setup: false },
      },
      ...WITHOUT_PASSKEYS,
      500: FAILED,
    },
    async handle(_asked, { migrated, passkeyAuth }) {
      await migrated();
      return passkeyAuth().status();
    },
  }),
  open({
    id: "startRegistration",
    path: "/api/auth/register/options",
    summary: "Start to register a passkey",
    description:
      "For the first admin, with an email, or for whoever has a sign-in link or a recovery link. A refusal uses nothing up: a link that worked still does.",
    body: {
      schema: z.union([
        z.object({
          email: z.string().max(320).describe("The email of an admin set on the server, in any case."),
          name: z.string().max(200).nullish(),
        }),
        z.object({ token }),
        z.object({ recovery }),
      ]),
      example: EXAMPLES.sent.startRegistration,
    },
    works: {
      description: "What to make the passkey from.",
      schema: z.object({ options: creationOptions }),
      example: EXAMPLES.creationOptions,
    },
    refused: ["LINK_GONE", "ADMIN_EMAIL_NEEDED", "ALREADY_SET_UP", "TOO_MANY_SIGN_INS"],
    broke: FAILED,
    handle: (auth, asked) => auth.startRegistration(asked),
  }),
  open({
    id: "register",
    path: "/api/auth/register/verify",
    summary: "Register a passkey, and sign in with it",
    description:
      "Send the link the options were made with, or none for the first admin. A refusal with a code established no new session. Most use up the challenge, INVALID_REQUEST too, as the name and parts of the passkey are read after it, so start again with new options. With PASSKEY_NOT_REGISTERED the passkey was stored, and the link used if there was one, and then the person's access was removed.",
    body: {
      schema: z.object({
        credential: z
          .object({ id: z.string(), response: z.object({ clientDataJSON: base64url, attestationObject: base64url }) })
          .describe("The new passkey, as its toJSON() writes it."),
        token: token.optional(),
        recovery: recovery.optional(),
        name: z.string().max(200).optional().describe("The person's name. Left out or empty, it stays as it is."),
      }),
      example: EXAMPLES.sent.register,
    },
    works: SESSION,
    refused: [
      "LINK_GONE",
      "CHALLENGE_GONE",
      "PASSKEY_NOT_VERIFIED",
      "PASSKEY_NOT_REGISTERED",
      "ALREADY_SET_UP",
      "PASSKEY_ALREADY_REGISTERED",
    ],
    broke: errorAnswer(
      "Something went wrong. The passkey can already be stored and the link used, so try to sign in with it before starting again.",
    ),
    handle: (auth, asked) => auth.register(asked),
  }),
  open({
    id: "startSignIn",
    path: "/api/auth/sign-in/options",
    summary: "Start to sign in",
    description: "A refusal uses nothing up.",
    body: { schema: z.object({}), example: {} },
    works: {
      description: "What to ask the browser for a passkey with.",
      schema: z.object({ options: requestOptions }),
      example: EXAMPLES.requestOptions,
    },
    refused: ["TOO_MANY_SIGN_INS"],
    broke: FAILED,
    handle: (auth) => auth.startSignIn(),
  }),
  open({
    id: "signIn",
    path: "/api/auth/sign-in/verify",
    summary: "Sign in with a passkey",
    description:
      "A refusal with a code established no new session. Most use up the challenge, INVALID_REQUEST too, as parts of the passkey's answer are read after it, so start again with new options.",
    body: {
      schema: z.object({
        credential: z
          .object({
            id: z.string().max(1000),
            response: z.object({ clientDataJSON: base64url, authenticatorData: base64url, signature: base64url }),
          })
          .describe("What the passkey answered, as its toJSON() writes it."),
      }),
      example: EXAMPLES.sent.signIn,
    },
    works: SESSION,
    refused: ["CHALLENGE_GONE", "PASSKEY_NOT_VERIFIED", [401, "PASSKEY_NOT_VERIFIED"], "PASSKEY_NOT_REGISTERED"],
    broke: errorAnswer(
      "Something went wrong. The passkey stays stored if it was, and a session that nobody has the cookie of can be stored too. Start again with new options.",
    ),
    handle: (auth, asked) => auth.signIn(asked),
  }),
  open({
    id: "signOut",
    path: "/api/auth/sign-out",
    summary: "Sign out",
    description:
      "Ends the session of the cookie that was sent, and removes the cookie. The person's other sessions go on. Without a session, or with one that already ended, it answers the same. A refusal says neither that the person is signed out nor that their session still works.",
    body: { schema: z.object({}), example: {} },
    works: { ...SESSION, description: "This browser is signed out." },
    broke: errorAnswer("Something went wrong. The session may have ended or not, and the browser still has its cookie."),
    handle: (auth, asked) => auth.signOut(asked),
  }),
  defineOperation({
    id: "makeSignInLink",
    method: "POST",
    path: "/api/auth/links",
    params: {},
    summary: "Make a sign-in link",
    description:
      "Everyone can make one for themselves, to use another device. Admins can make one for anyone, which also lists that person. It works once, for 7 days, and earlier ones keep working.",
    audience: "workspace",
    needsPasskeys: true,
    signIn: "person",
    body: {
      schema: z.object({ email: z.string().max(320).describe("Who it signs in, in any case.") }),
      example: EXAMPLES.sent.signInLink,
    },
    answers: {
      200: {
        description: "The link. Show it now: it can't be read again.",
        schema: z.object({ url: z.string().describe("Whoever has it can sign in as that person.") }),
        example: EXAMPLES.signInLink,
      },
      ...WITHOUT_PASSKEYS,
      ...refusals(...BODY_REFUSALS, "ADMINS_ONLY"),
      500: errorAnswer("Something went wrong. A link that nobody can see may have been made, and it expires by itself. Make another."),
    },
    handle: (asked, { passkeyAuth }) => passkeyAuth().makeLink(asked),
  }),
  defineOperation({
    id: "removeAccess",
    method: "POST",
    path: "/api/auth/revoke",
    params: {},
    summary: "Remove someone's access",
    description:
      "For admins, and not for their own. Removes the person's passkeys, sessions, links and publish rights. They stay listed, and a new sign-in link lets them in again.",
    audience: "workspace",
    needsPasskeys: true,
    signIn: "person",
    body: {
      schema: z.object({ email: z.string().max(320).describe("Whose access it is, in any case.") }),
      example: EXAMPLES.sent.removedAccess,
    },
    answers: { 200: SAVED, ...WITHOUT_PASSKEYS, ...refusals(...BODY_REFUSALS, "ADMINS_ONLY"), 500: SAVE_BROKE },
    handle: (asked, { passkeyAuth }) => passkeyAuth().removeAccess(asked),
  }),
];
