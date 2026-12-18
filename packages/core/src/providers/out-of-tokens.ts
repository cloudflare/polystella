import { OutputExhaustedError } from "../translator.js";

/** A reply cut off at the output token limit is unusable, so it fails with a typed error instead of a parse error. */
export function outOfTokensError(modelId: string, maxTokens: number): OutputExhaustedError {
  return new OutputExhaustedError({ modelId, maxTokens });
}
