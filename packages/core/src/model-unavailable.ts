/**
 * The provider confirmed this model can't serve the request: it is unknown, removed or not allowed for the account,
 * or it is out of capacity. With a fallback chain, the batch moves to the next model at once. A translator throws it,
 * or sets it as the `cause` of the error it would throw anyway, so a `PermanentProviderError` stays permanent and
 * the call behaves as before when no model is next.
 */
export class ModelUnavailableError extends Error {
  readonly _tag = "ModelUnavailableError" as const;

  constructor(
    readonly modelId: string,
    options?: ErrorOptions,
  ) {
    super(`[polystella] model "${modelId}" is unavailable`, options);
    this.name = "ModelUnavailableError";
  }
}

export function isModelUnavailableError(error: unknown): error is ModelUnavailableError {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "ModelUnavailableError";
}

/** `error` is, or was caused by, a `ModelUnavailableError`. */
export function confirmsModelUnavailable(error: unknown): boolean {
  return isModelUnavailableError(error) || (error instanceof Error && isModelUnavailableError(error.cause));
}
