import { describe, expect, it } from "vitest";
import { linkToken } from "./SignIn";

describe("linkToken", () => {
  it("tells a recovery link from a sign-in link and ignores other hashes", () => {
    expect(linkToken("#recover=abc-_1")).toEqual({ token: "abc-_1", recovery: true });
    expect(linkToken("#sign-in=abc-_1")).toEqual({ token: "abc-_1", recovery: false });
    for (const hash of ["", "#", "#recover=", "#sign-in=", "#other=x", "recover=x", "#recovery=x", "x#recover=x", "#/recover=x"]) {
      expect(linkToken(hash), hash).toBeNull();
    }
  });
});
