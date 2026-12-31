import { HttpError } from "./parse.js";

/** Why the workspace's routes refuse something: the status, and what the API document says of the code. */
export const REFUSALS = {
  INVALID_REQUEST: [400, "The request isn't valid. error says what."],
  NOTHING_TO_EXPORT: [400, "The format can't make a file of this glossary. error says why."],
  SIGN_IN_REQUIRED: [401, "Nobody is signed in."],
  PROJECT_NOT_FOUND: [404, "There is no such project."],
  SOURCE_NOT_FOUND: [404, "The project has no such content source."],
  LOCALE_NOT_USED: [404, "The project or content source doesn't use this locale, or for shared layers no project does."],
  ENTRY_NOT_FOUND: [404, "There is no such entry, published or drafted."],
  RULE_NOT_FOUND: [404, "No layer has a rule with this ruleId."],
  DRAFT_NOT_FOUND: [404, "The entry has no draft. Someone may have published or discarded it."],
  REQUEST_NOT_FOUND: [404, "There is no such approval request."],
  REQUEST_CLOSED: [409, "The approval request is already closed."],
  PUBLISHING_NOW: [503, "People kept publishing while this was read. Send the same request again after Retry-After seconds."],
} as const satisfies Record<string, readonly [status: number, meaning: string]>;

export type RefusalCode = keyof typeof REFUSALS;

export const refusal = (code: RefusalCode, message: string, retryAfterSeconds?: number): HttpError =>
  new HttpError(REFUSALS[code][0], message, code, retryAfterSeconds);
