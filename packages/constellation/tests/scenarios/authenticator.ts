// A software passkey device. Web APIs only, so the workerd tests can use it too.
import { decodeBase64urlIgnorePadding, encodeBase64urlNoPadding } from "@oslojs/encoding";

const ORIGIN = "https://glossary.test";

export const encode = (text: string) => new TextEncoder().encode(text);
const b64 = encodeBase64urlNoPadding;
const concat = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((p) => [...p]));
const digest = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const uint32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

/** Just enough CBOR for an attestation object and a COSE key. */
function cbor(value: Cbor): Uint8Array {
  const head = (major: number, n: number) =>
    n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255];
  if (typeof value === "number") return new Uint8Array(value >= 0 ? head(0, value) : head(1, -1 - value));
  if (typeof value === "string") return concat(head(3, encode(value).length), encode(value));
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  return concat(head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

/** Web Crypto signs ECDSA as r‖s; WebAuthn sends DER. */
function der(signature: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    const trimmed = bytes.slice(i);
    const body = (trimmed[0] ?? 0) & 0x80 ? concat([0], trimmed) : trimmed;
    return concat([0x02, body.length], body);
  };
  const body = concat(integer(signature.slice(0, 32)), integer(signature.slice(32)));
  return concat([0x30, body.length], body);
}

export interface Options {
  challenge: string;
  rp?: { id: string };
  rpId?: string;
  user?: { id: string; name: string };
}

/** A software passkey: an ES256 key that answers WebAuthn the way a browser would. */
export class Authenticator {
  readonly id = crypto.getRandomValues(new Uint8Array(16));
  counter = 0;
  private constructor(
    private readonly keys: CryptoKeyPair,
    private readonly rsa = false,
  ) {}

  static async create() {
    return new Authenticator(await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]));
  }

  /** A fixed key, so a coordinate that starts with a zero byte (1 in 256 random keys) is tested every run. */
  static async fromJwk(jwk: { crv: string; d: string; x: string; y: string }) {
    const algorithm = { name: "ECDSA", namedCurve: "P-256" };
    const privateJwk = { ...jwk, kty: "EC" };
    const { d: _private, ...publicJwk } = privateJwk;
    return new Authenticator({
      privateKey: await crypto.subtle.importKey("jwk", privateJwk, algorithm, false, ["sign"]),
      publicKey: await crypto.subtle.importKey("jwk", publicJwk, algorithm, true, ["verify"]),
    });
  }

  static async createRsa() {
    const algorithm = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
    return new Authenticator(await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]), true);
  }

  private async coseKey(longX = false) {
    if (this.rsa) {
      const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey);
      return cbor(
        new Map<number, Cbor>([
          [1, 3],
          [3, -257],
          [-1, decodeBase64urlIgnorePadding(String(jwk.n))],
          [-2, decodeBase64urlIgnorePadding(String(jwk.e))],
        ]),
      );
    }
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", this.keys.publicKey));
    return cbor(
      new Map<number, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, longX ? concat([0], raw.slice(1, 33)) : raw.slice(1, 33)],
        [-3, raw.slice(33)],
      ]),
    );
  }

  /** `flags` and `rpId` let tests send what a broken or hostile authenticator would. */
  async register(options: Options, origin = ORIGIN, { flags = 0x45, rpId = options.rp?.id ?? "", authId = this.id, longX = false } = {}) {
    const coseKey = await this.coseKey(longX);
    const authData = concat(
      await digest(encode(rpId)),
      [flags],
      uint32(this.counter),
      new Uint8Array(16),
      [0, authId.length],
      authId,
      coseKey,
    );
    const clientDataJSON = encode(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
    const attestationObject = cbor(
      new Map<string, Cbor>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: "public-key",
      response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject) },
    };
  }

  async signIn(
    options: Options,
    { origin = ORIGIN, counter = ++this.counter, tamper = false, flags = 0x05, rpId = options.rpId ?? "", crossOrigin = false } = {},
  ) {
    const authenticatorData = concat(await digest(encode(rpId)), [flags], uint32(counter));
    const clientDataJSON = encode(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin }));
    const message = concat(authenticatorData, await digest(clientDataJSON));
    const algorithm = this.rsa ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", hash: "SHA-256" };
    const signature = new Uint8Array(await crypto.subtle.sign(algorithm, this.keys.privateKey, message));
    if (tamper) signature[10] = (signature[10] ?? 0) ^ 1;
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: "public-key",
      response: {
        clientDataJSON: b64(clientDataJSON),
        authenticatorData: b64(authenticatorData),
        signature: b64(this.rsa ? signature : der(signature)),
      },
    };
  }
}
