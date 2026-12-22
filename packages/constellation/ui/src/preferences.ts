type Reader = Pick<Storage, "getItem">;
type Writer = Pick<Storage, "setItem" | "removeItem">;

/** One key per person, so two people sharing a browser each keep their own choice. */
export const showDetailsKey = (email: string): string => `constellation.showDetails:${email}`;

// Storage can throw (blocked cookies, private windows), and the switch is a convenience, so it falls back to off.
export function readShowDetails(storage: Reader | undefined, email: string): boolean {
  try {
    return storage?.getItem(showDetailsKey(email)) === "1";
  } catch {
    return false;
  }
}

export function writeShowDetails(storage: Writer | undefined, email: string, on: boolean): void {
  try {
    if (on) storage?.setItem(showDetailsKey(email), "1");
    else storage?.removeItem(showDetailsKey(email));
  } catch {
    // The choice then lasts until the page closes.
  }
}

/** `localStorage`, or undefined where reading it throws. */
export function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}
