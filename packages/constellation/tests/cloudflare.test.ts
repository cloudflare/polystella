import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { access } from "../src/cloudflare.js";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-123";
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const encode = (value: unknown): string => base64Url(new TextEncoder().encode(JSON.stringify(value)));

let keys: CryptoKeyPair;
let otherKeys: CryptoKeyPair;

beforeAll(async () => {
  const generate = () =>
    crypto.subtle.generateKey({ ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
  [keys, otherKeys] = await Promise.all([generate(), generate()]);
});

afterEach(() => vi.unstubAllGlobals());

function stubCerts() {
  const fetchMock = vi.fn(async () => Response.json({ keys: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" }] }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function jwt(claims: Record<string, unknown>, { kid = "k1", signer = keys.privateKey, alg = "RS256" } = {}) {
  const unsigned = `${encode({ alg, kid })}.${encode(claims)}`;
  const signature = new Uint8Array(await crypto.subtle.sign(algorithm, signer, new TextEncoder().encode(unsigned)));
  return `${unsigned}.${base64Url(signature)}`;
}

const valid = () => ({ iss: `https://${TEAM}`, aud: [AUD], exp: Math.floor(Date.now() / 1000) + 60, email: "inger@example.com" });
const request = (token: string) => new Request("https://app.test/api/state", { headers: { "cf-access-jwt-assertion": token } });

describe("access", () => {
  it("accepts a valid token and caches the signing keys", async () => {
    const fetchMock = stubCerts();
    const identity = access({ teamDomain: TEAM, audience: AUD });
    expect(await identity(request(await jwt(valid())))).toEqual({ email: "inger@example.com" });
    expect(await identity(request(await jwt(valid())))).toEqual({ email: "inger@example.com" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // With a timeout, so a slow key endpoint can't hold requests open.
    expect(fetchMock).toHaveBeenCalledWith(`https://${TEAM}/cdn-cgi/access/certs`, { signal: expect.any(AbortSignal) as AbortSignal });
  });

  it("rejects wrong audience, issuer, expiry, signature and garbage", async () => {
    stubCerts();
    const identity = access({ teamDomain: TEAM, audience: AUD });
    expect(await identity(new Request("https://app.test/"))).toBeNull();
    expect(await identity(request("not.a.jwt!"))).toBeNull();
    expect(await identity(request(await jwt({ ...valid(), aud: ["other"] })))).toBeNull();
    expect(await identity(request(await jwt({ ...valid(), iss: "https://evil.cloudflareaccess.com" })))).toBeNull();
    expect(await identity(request(await jwt({ ...valid(), exp: 1 })))).toBeNull();
    expect(await identity(request(await jwt(valid(), { signer: otherKeys.privateKey })))).toBeNull();
    expect(await identity(request(await jwt({ ...valid(), email: undefined })))).toBeNull();
    expect(await identity(request(await jwt(valid(), { alg: "HS256" })))).toBeNull();
    expect(await identity(request(await jwt({ ...valid(), nbf: Math.floor(Date.now() / 1000) + 600 })))).toBeNull();
  });

  describe("service tokens", () => {
    const CLIENT_ID = "e367826f93b8d71185e03fe518aff3b4.access";
    // The shape Access signs for a service token: no email, an empty sub and the Client ID as common_name.
    const machine = () => ({
      type: "app",
      iss: `https://${TEAM}`,
      aud: [AUD],
      exp: Math.floor(Date.now() / 1000) + 60,
      common_name: CLIENT_ID,
      sub: "",
    });

    it("returns a machine identity for a verified service-token JWT", async () => {
      stubCerts();
      expect(await access({ teamDomain: TEAM, audience: AUD })(request(await jwt(machine())))).toEqual({ machine: CLIENT_ID });
    });

    it("rejects forged, wrong-audience, wrong-issuer, expired and not-yet-valid service-token JWTs", async () => {
      stubCerts();
      const identity = access({ teamDomain: TEAM, audience: AUD });
      for (const token of [
        await jwt(machine(), { signer: otherKeys.privateKey }),
        `${(await jwt(machine())).split(".").slice(0, 2).join(".")}.${(await jwt({ ...machine(), common_name: "x.access" })).split(".")[2] ?? ""}`,
        await jwt({ ...machine(), aud: ["other"] }),
        await jwt({ ...machine(), iss: "https://evil.cloudflareaccess.com" }),
        await jwt({ ...machine(), exp: Math.floor(Date.now() / 1000) - 1 }),
        await jwt({ ...machine(), nbf: Math.floor(Date.now() / 1000) + 600 }),
        await jwt(machine(), { alg: "none" }),
      ]) {
        expect(await identity(request(token))).toBeNull();
      }
    });

    it("never turns a person's JWT into a machine, and needs an empty sub and a Client ID", async () => {
      stubCerts();
      const identity = access({ teamDomain: TEAM, audience: AUD });
      const person = { ...valid(), sub: "7335d417-61da-459d-899c-0a01c76a2bbe" };
      expect(await identity(request(await jwt({ ...person, common_name: CLIENT_ID })))).toEqual({ email: "inger@example.com" });
      for (const claims of [
        { ...machine(), sub: "7335d417-61da-459d-899c-0a01c76a2bbe" },
        { ...machine(), sub: undefined },
        { ...machine(), common_name: "" },
        { ...machine(), common_name: 42 },
        { ...machine(), common_name: undefined },
        // Only a service token Client ID, never another certificate name such as one from a client certificate.
        { ...machine(), common_name: "build.example.com" },
        { ...machine(), common_name: "x.access" },
        { ...machine(), common_name: CLIENT_ID.toUpperCase() },
        { ...machine(), common_name: `${CLIENT_ID} ` },
        { ...person, email: "" },
      ]) {
        expect(await identity(request(await jwt(claims))), JSON.stringify(claims)).toBeNull();
      }
    });

    it("ignores raw service-token headers without a verified JWT", async () => {
      const fetchMock = stubCerts();
      const identity = access({ teamDomain: TEAM, audience: AUD });
      const raw = new Request("https://app.test/api/v1/requests", {
        headers: {
          "cf-access-client-id": CLIENT_ID,
          "cf-access-client-secret": "secret",
          "cf-access-authenticated-user-email": "inger@example.com",
        },
      });
      expect(await identity(raw)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("accepts any of several audiences and nothing else", async () => {
      stubCerts();
      const identity = access({ teamDomain: TEAM, audience: [AUD, "machine-aud"] });
      expect(await identity(request(await jwt({ ...machine(), aud: ["machine-aud"] })))).toEqual({ machine: CLIENT_ID });
      expect(await identity(request(await jwt({ ...valid(), aud: AUD })))).toEqual({ email: "inger@example.com" });
      expect(await identity(request(await jwt({ ...machine(), aud: ["third-aud"] })))).toBeNull();
      expect(await access({ teamDomain: TEAM, audience: [] })(request(await jwt(machine())))).toBeNull();
    });
  });

  it("takes the audience as a string or a list, and never matches an empty one", async () => {
    stubCerts();
    const asString = access({ teamDomain: TEAM, audience: AUD });
    expect(await asString(request(await jwt({ ...valid(), aud: AUD })))).toEqual({ email: "inger@example.com" });
    expect(await asString(request(await jwt({ ...valid(), aud: [AUD] })))).toEqual({ email: "inger@example.com" });
    const withEmpty = access({ teamDomain: TEAM, audience: ["", AUD] });
    expect(await withEmpty(request(await jwt(valid())))).toEqual({ email: "inger@example.com" });
    for (const aud of ["", [""], undefined]) {
      expect(await withEmpty(request(await jwt({ ...valid(), aud }))), JSON.stringify(aud)).toBeNull();
    }
    expect(await access({ teamDomain: TEAM, audience: "" })(request(await jwt({ ...valid(), aud: undefined })))).toBeNull();
  });

  it("refetches keys for an unknown kid at most once a minute", async () => {
    const fetchMock = stubCerts();
    const identity = access({ teamDomain: TEAM, audience: AUD });
    await identity(request(await jwt(valid())));
    expect(await identity(request(await jwt(valid(), { kid: "unknown" })))).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    expect(await identity(request(await jwt(valid(), { kid: "unknown" })))).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it("keeps the old keys when a refetch fails and skips keys it can't import", async () => {
    const publicJwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          keys: [
            { kty: "EC", crv: "P-256", kid: "odd" },
            { ...publicJwk, kid: "k1" },
          ],
        }),
      )
      .mockRejectedValueOnce(new Error("Access is down"));
    vi.stubGlobal("fetch", fetchMock);
    const identity = access({ teamDomain: TEAM, audience: AUD });
    expect(await identity(request(await jwt(valid())))).toEqual({ email: "inger@example.com" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    expect(await identity(request(await jwt(valid(), { kid: "unknown" })))).toBeNull();
    expect(await identity(request(await jwt(valid())))).toEqual({ email: "inger@example.com" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });
});
