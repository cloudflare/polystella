/** WebAuthn by hand: the server speaks base64url JSON, the browser speaks ArrayBuffers. */

interface CredentialDescriptorJSON {
  id: string;
  type: "public-key";
  transports?: AuthenticatorTransport[];
}

export interface CreationOptionsJSON {
  challenge: string;
  rp: { name: string; id?: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  excludeCredentials?: CredentialDescriptorJSON[];
}

export interface RequestOptionsJSON {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: CredentialDescriptorJSON[];
}

export interface RegistrationJSON {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
}

export interface AuthenticationJSON {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
}

export function toBase64url(buffer: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): ArrayBuffer {
  const binary = atob(
    text
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(text.length / 4) * 4, "="),
  );
  return Uint8Array.from(binary, (c) => c.charCodeAt(0)).buffer;
}

const descriptors = (list: CredentialDescriptorJSON[] = []): PublicKeyCredentialDescriptor[] =>
  list.map((d) => ({ ...d, id: fromBase64url(d.id) }));

export function registrationJSON(credential: {
  id: string;
  rawId: ArrayBuffer;
  response: { clientDataJSON: ArrayBuffer; attestationObject: ArrayBuffer; getTransports?: () => string[] };
}): RegistrationJSON {
  const { response } = credential;
  const transports = response.getTransports?.();
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: "public-key",
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      attestationObject: toBase64url(response.attestationObject),
      ...(transports ? { transports } : {}),
    },
  };
}

export function authenticationJSON(credential: {
  id: string;
  rawId: ArrayBuffer;
  response: { clientDataJSON: ArrayBuffer; authenticatorData: ArrayBuffer; signature: ArrayBuffer; userHandle: ArrayBuffer | null };
}): AuthenticationJSON {
  const { response } = credential;
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: "public-key",
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.authenticatorData),
      signature: toBase64url(response.signature),
      ...(response.userHandle ? { userHandle: toBase64url(response.userHandle) } : {}),
    },
  };
}

/** Turns the browser's cancel and timeout errors into something a person can act on. */
export function friendlyPasskeyError(error: unknown): Error {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "AbortError")
      return new Error("The passkey prompt was closed or timed out. Try again when you're ready.");
    if (error.name === "InvalidStateError") return new Error("This device already has a passkey for you. Sign in with it instead.");
    if (error.name === "SecurityError") return new Error("Passkeys don't work on this address. Open Constellation from its usual URL.");
  }
  return error instanceof Error ? error : new Error(String(error));
}

function supported(): void {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials)
    throw new Error("This browser doesn't support passkeys. Try a recent Chrome, Edge, Firefox or Safari.");
}

export async function createPasskey(options: CreationOptionsJSON): Promise<RegistrationJSON> {
  supported();
  const publicKey: PublicKeyCredentialCreationOptions = {
    ...options,
    challenge: fromBase64url(options.challenge),
    user: { ...options.user, id: fromBase64url(options.user.id) },
    excludeCredentials: descriptors(options.excludeCredentials),
  };
  const credential = await navigator.credentials.create({ publicKey }).catch((e: unknown) => {
    throw friendlyPasskeyError(e);
  });
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAttestationResponse))
    throw new Error("The browser didn't return a passkey.");
  return registrationJSON({ id: credential.id, rawId: credential.rawId, response: credential.response });
}

export async function getPasskey(options: RequestOptionsJSON): Promise<AuthenticationJSON> {
  supported();
  const publicKey: PublicKeyCredentialRequestOptions = {
    ...options,
    challenge: fromBase64url(options.challenge),
    allowCredentials: descriptors(options.allowCredentials),
  };
  const credential = await navigator.credentials.get({ publicKey }).catch((e: unknown) => {
    throw friendlyPasskeyError(e);
  });
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse))
    throw new Error("The browser didn't return a passkey.");
  return authenticationJSON({ id: credential.id, rawId: credential.rawId, response: credential.response });
}
