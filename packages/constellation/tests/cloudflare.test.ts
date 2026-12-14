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
    expect(fetchMock).toHaveBeenCalledWith(`https://${TEAM}/cdn-cgi/access/certs`);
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
