import { describe, expect, it } from "vitest";
import { readShowDetails, showDetailsKey, writeShowDetails } from "./preferences";

const memory = (): Storage => {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  };
};

const broken: Storage = {
  ...memory(),
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
  removeItem: () => {
    throw new Error("blocked");
  },
};

describe("Show details preference", () => {
  it("is off until someone turns it on, and is remembered", () => {
    const storage = memory();
    expect(readShowDetails(storage, "inger@example.com")).toBe(false);
    writeShowDetails(storage, "inger@example.com", true);
    expect(readShowDetails(storage, "inger@example.com")).toBe(true);
    writeShowDetails(storage, "inger@example.com", false);
    expect(readShowDetails(storage, "inger@example.com")).toBe(false);
  });

  it("is kept per person", () => {
    const storage = memory();
    writeShowDetails(storage, "inger@example.com", true);
    expect(readShowDetails(storage, "roberta@example.com")).toBe(false);
    expect(showDetailsKey("inger@example.com")).not.toBe(showDetailsKey("roberta@example.com"));
  });

  it("falls back to off when storage is missing or throws", () => {
    expect(readShowDetails(undefined, "inger@example.com")).toBe(false);
    expect(readShowDetails(broken, "inger@example.com")).toBe(false);
    expect(() => writeShowDetails(broken, "inger@example.com", true)).not.toThrow();
    expect(() => writeShowDetails(undefined, "inger@example.com", true)).not.toThrow();
  });
});
