import { HttpError } from "./parse.js";

/**
 * Why the workspace's routes, and a service account's requests to publish, refuse something: the usual status, and what the API
 * document says of the code: what it means, then what helps. Only give one when it is certain that no save was applied, or, for
 * register and sign in, that the request established no new session.
 */
export const REFUSALS = {
  INVALID_REQUEST: [400, "The request isn't valid. Correct what error says."],
  STATE_ALREADY_SET: [400, "Another entry of the same layer already turns this entry on or off. Delete that one first."],
  ID_RETIRED: [400, "A deleted project or content source had this id. Use another id."],
  NOTHING_TO_EXPORT: [400, "The format can't make a file of this glossary. error says why, and another format may work."],
  LINK_GONE: [
    400,
    "The sign-in or recovery link expired, was already used or replaced, or was never there. It may have worked while its answer got lost, so try to sign in, then ask whom error names for a new one.",
  ],
  CHALLENGE_GONE: [400, "The sign-in took too long or was already used. Start again with new options."],
  PASSKEY_NOT_VERIFIED: [400, "The passkey couldn't be verified. Start again with new options."],
  SIGN_IN_REQUIRED: [401, "Nobody is signed in. Sign in, then send the request again."],
  PASSKEY_NOT_REGISTERED: [401, "The passkey isn't registered here, or its access was removed. Ask an admin for a sign-in link."],
  PUBLISH_NOT_ALLOWED: [403, "The person can't publish in one of the layers this needs. Someone who can has to do it."],
  PIN_NOT_ALLOWED: [403, "The person can't choose which release this content source serves. Someone who can publish all of it has to."],
  ADMIN_EMAIL_NEEDED: [403, "The email isn't one of the admins' set on the server. Use one that is."],
  ADMINS_ONLY: [403, "Only admins can do this. Ask one."],
  NOT_YOUR_REQUEST: [403, "Only the person who asked can withdraw an approval request. A publisher can return it instead."],
  DRAFT_NOT_ALLOWED: [403, "The entry isn't there, or the service account can't draft it. Check its ref and the account's permissions."],
  PROJECT_NOT_FOUND: [404, "There is no such project. Load the projects again and pick another."],
  SOURCE_NOT_FOUND: [404, "The project has no such content source. Load the project again and pick another."],
  LOCALE_NOT_USED: [
    404,
    "The project or content source doesn't use this locale, or for shared layers no project does. Pick another locale, or add it to the project.",
  ],
  ENTRY_NOT_FOUND: [404, "There is no such entry, published or drafted. Load the layer again."],
  RULE_NOT_FOUND: [404, "No layer has a rule with this ruleId. Load the layer again."],
  DRAFT_NOT_FOUND: [404, "The entry has no draft. Someone may have published or discarded it, so load the list of drafts again."],
  REQUEST_NOT_FOUND: [404, "There is no such approval request. Load the requests again."],
  SERVICE_ACCOUNT_NOT_FOUND: [404, "There is no such service account. Load the overview again."],
  CREDENTIAL_NOT_FOUND: [404, "The service account has no such key or linked identity. Load the overview again."],
  ALREADY_SET_UP: [409, "Someone already set Constellation up. Sign in instead."],
  PASSKEY_ALREADY_REGISTERED: [409, "The passkey is already registered. Sign in with it instead."],
  REQUEST_CLOSED: [409, "The approval request is already closed. Open it to see how it ended."],
  ENTRIES_CHANGED: [
    409,
    "Someone else changed some of these entries. drafts and gone say what they are now: send that as their base to save over it.",
  ],
  DRAFTS_CHANGED: [409, "Some of these drafts were stored again or are gone. Look at the drafts again, then send their new versions."],
  PUBLISHED_SINCE: [409, "Someone published after the preview. Ask for a new preview, then publish with its fingerprint."],
  PREVIEW_OUTDATED: [409, "What these drafts would publish or remove isn't what the preview showed. Show the person a new preview first."],
  REQUEST_OUTDATED: [
    409,
    "Approving would now publish something else than what was asked for or confirmed. Show the person a new preview, then confirm that one.",
  ],
  PUBLISHED_OVER: [
    409,
    "Someone published another version of some of these entries after they were drafted. Edit or discard those drafts, or return the approval request.",
  ],
  REMOVAL_BLOCKED: [
    409,
    "This removes part of a pending approval request that also changes something else. Withdraw or return that request first.",
  ],
  CHANGED_MEANWHILE: [409, "Someone else published or saved at the same moment. Send the same request again."],
  REVIEW_FLAG_CHANGED: [409, "One of these entries no longer has the review flag that was sent. Load the layer again and look at it."],
  MODEL_SETTINGS_CHANGED: [409, "Someone changed the layer's model settings after the revision that was sent. Load them again."],
  MODEL_SETTINGS_BREAK: [409, "Model settings of other layers wouldn't work any more. Change the ones breaks lists first."],
  CREDENTIAL_REVOKED: [409, "The key or linked identity is already revoked. Nothing else is needed."],
  IDENTITY_ALREADY_LINKED: [409, "The machine identity is already linked to a service account. Revoke that link first."],
  DRAFTS_FULL: [413, "All drafts together would take too much room. Publish or discard some first."],
  REQUEST_TOO_LARGE: [413, "The request holds too much at once. Send less at a time."],
  UNSUPPORTED_MEDIA_TYPE: [415, "The body isn't JSON. Send it as application/json."],
  TOO_MANY_SIGN_INS: [429, "Too many people are signing in at once. Try again in a few minutes."],
  PRICES_REFRESH_TOO_SOON: [
    429,
    "The model prices were just read, are being read, or a source just failed. Ask again after Retry-After seconds.",
  ],
  TOO_MANY_REQUESTS: [
    429,
    "The service account has too many requests that are pending or less than an hour old. Withdraw one, or ask again later.",
  ],
  STORAGE_FULL: [507, "There is no room left to store this. Discard drafts nobody needs, or ask an admin to make room."],
  PUBLISHING_NOW: [503, "People kept publishing while this was read. Send the same request again after Retry-After seconds."],
} as const satisfies Record<string, readonly [status: number, meaning: string]>;

export type RefusalCode = keyof typeof REFUSALS;

export const refusal = (code: RefusalCode, message: string, retryAfterSeconds?: number): HttpError =>
  new HttpError(REFUSALS[code][0], message, code, retryAfterSeconds);

/** For a route that refuses this with another status than the usual one. */
export const refusalAt = (status: number, code: RefusalCode, message: string): HttpError => new HttpError(status, message, code);
