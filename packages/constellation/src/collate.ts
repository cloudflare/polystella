/** Sorts text the same everywhere: `localeCompare` alone follows the language of the machine or browser it runs on. */
export const compareText: (a: string, b: string) => number = new Intl.Collator("en").compare;
