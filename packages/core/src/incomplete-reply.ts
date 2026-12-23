/**
 * The provider answered, but its reply lacks a translation it was asked for or holds an empty one, so the whole reply
 * is discarded. It keeps the name `Error`: callers see the message, and outcomes the code `INCOMPLETE_REPLY`.
 */
export class IncompleteReplyError extends Error {}
