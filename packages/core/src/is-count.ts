/** A usable token count, or any other number that must be finite and 0 or more. */
export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
