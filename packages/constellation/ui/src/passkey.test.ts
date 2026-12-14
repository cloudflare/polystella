import { describe, expect, it } from "vitest";
import { authenticationJSON, friendlyPasskeyError, fromBase64url, registrationJSON, toBase64url } from "./passkey";

const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;

describe("base64url", () => {
  it("round-trips every length without padding or + and /", () => {
    for (let n = 0; n < 8; n++) {
      const buffer = bytes(...Array.from({ length: n }, (_, i) => 250 + i));
      const text = toBase64url(buffer);
      expect(text).not.toMatch(/[=+/]/);
      expect(new Uint8Array(fromBase64url(text))).toEqual(new Uint8Array(buffer));
    }
  });

  it("uses the URL-safe alphabet", () => {
    expect(toBase64url(bytes(0xfb, 0xff))).toBe("-_8");
    expect([...new Uint8Array(fromBase64url("-_8"))]).toEqual([0xfb, 0xff]);
  });
});

describe("serializers", () => {
  it("turns a new passkey into the registration JSON, with transports when the browser has them", () => {
    const response = { clientDataJSON: bytes(1), attestationObject: bytes(2), getTransports: () => ["internal", "hybrid"] };
    expect(registrationJSON({ id: "abc", rawId: bytes(3), response })).toEqual({
      id: "abc",
      rawId: "Aw",
      type: "public-key",
      response: { clientDataJSON: "AQ", attestationObject: "Ag", transports: ["internal", "hybrid"] },
    });
    const { getTransports: _, ...older } = response;
    expect(registrationJSON({ id: "abc", rawId: bytes(3), response: older }).response).not.toHaveProperty("transports");
  });

  it("turns a sign-in into the authentication JSON, leaving out a missing user handle", () => {
    const response = { clientDataJSON: bytes(1), authenticatorData: bytes(2), signature: bytes(3), userHandle: bytes(4) };
    expect(authenticationJSON({ id: "abc", rawId: bytes(5), response })).toEqual({
      id: "abc",
      rawId: "BQ",
      type: "public-key",
      response: { clientDataJSON: "AQ", authenticatorData: "Ag", signature: "Aw", userHandle: "BA" },
    });
    expect(authenticationJSON({ id: "abc", rawId: bytes(5), response: { ...response, userHandle: null } }).response).not.toHaveProperty(
      "userHandle",
    );
  });

  it("explains a cancelled prompt in plain words", () => {
    expect(friendlyPasskeyError(new DOMException("The operation either timed out or was not allowed.", "NotAllowedError")).message).toMatch(
      /closed or timed out/,
    );
    const other = new Error("boom");
    expect(friendlyPasskeyError(other)).toBe(other);
  });
});
