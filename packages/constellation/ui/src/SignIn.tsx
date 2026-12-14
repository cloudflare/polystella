import { Banner, Button, Input, Text } from "@cloudflare/kumo";
import { FingerprintIcon, SparkleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { type FormEvent, type ReactNode, useState } from "react";
import { type CreationOptionsJSON, type RequestOptionsJSON, createPasskey, getPasskey } from "./passkey";
import { errorMessage, messageOf } from "./sync";
import { Card } from "./ui";

export interface AuthStatus {
  setup: boolean;
}

/** Null when the host signs people in itself, so there's no built-in sign-in to show. */
export async function authStatus(): Promise<AuthStatus | null> {
  try {
    const response = await fetch("/api/auth/status");
    if (!response.ok) return null;
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && "setup" in body && typeof body.setup === "boolean" ? { setup: body.setup } : null;
  } catch {
    return null;
  }
}

async function post<T>(path: string, body: object): Promise<T> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(await errorMessage(response));
  return (await response.json()) as T;
}

/** Creates a passkey for a first admin (`email`), from a sign-in link (`token`) or a recovery link (`recovery`), which also signs in. */
async function register(start: { email: string; name: string } | { token: string } | { recovery: string }, name: string): Promise<void> {
  const { options } = await post<{ options: CreationOptionsJSON }>("/api/auth/register/options", start);
  const credential = await createPasskey(options);
  await post("/api/auth/register/verify", {
    credential,
    ...("token" in start ? { token: start.token } : {}),
    ...("recovery" in start ? { recovery: start.recovery } : {}),
    ...(name ? { name } : {}),
  });
}

async function signIn(): Promise<void> {
  const { options } = await post<{ options: RequestOptionsJSON }>("/api/auth/sign-in/options", {});
  await post("/api/auth/sign-in/verify", { credential: await getPasskey(options) });
}

export interface LinkToken {
  token: string;
  recovery: boolean;
}

/** The token from a sign-in link (`#sign-in=`) or an operator's recovery link (`#recover=`). */
export function linkToken(hash: string): LinkToken | null {
  const match = /^#(sign-in|recover)=(.+)$/.exec(hash);
  return match?.[2] ? { token: match[2], recovery: match[1] === "recover" } : null;
}

/** The token from a sign-in link, or the first-admin setup, or the passkey sign-in. */
export function SignIn({ link, status, onDone }: { link: LinkToken | null; status: AuthStatus | null; onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = (task: () => Promise<void>) => async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await task();
      onDone();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const nameField = (
    <Input label="Your name" description="Optional. Shown next to your changes." value={name} onChange={(e) => setName(e.target.value)} />
  );

  if (link?.recovery)
    return (
      <Screen title="Recover your access" error={error}>
        <form className="flex flex-col gap-3" onSubmit={run(() => register({ recovery: link.token }, name.trim()))}>
          <p className="text-sm text-kumo-subtle">
            Create a new passkey on this device. Your old passkeys stop working, you're signed out everywhere else, and any other sign-in
            links for you are cancelled.
          </p>
          {nameField}
          <Button type="submit" variant="primary" icon={<FingerprintIcon />} loading={busy}>
            Create passkey
          </Button>
        </form>
      </Screen>
    );

  if (link)
    return (
      <Screen title="Welcome to Constellation" error={error}>
        <form className="flex flex-col gap-3" onSubmit={run(() => register({ token: link.token }, name.trim()))}>
          <p className="text-sm text-kumo-subtle">
            Create a passkey on this device to sign in. You'll use it next time instead of a password.
          </p>
          {nameField}
          <Button type="submit" variant="primary" icon={<FingerprintIcon />} loading={busy}>
            Create passkey
          </Button>
        </form>
      </Screen>
    );

  if (status?.setup)
    return (
      <Screen title="Set up Constellation" error={error}>
        <form className="flex flex-col gap-3" onSubmit={run(() => register({ email: email.trim(), name: name.trim() }, name.trim()))}>
          <p className="text-sm text-kumo-subtle">
            Nobody has signed in yet. Use one of the admin emails set on the server. The first person to finish becomes the first admin and
            can invite everyone else.
          </p>
          <Input label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          {nameField}
          <Button type="submit" variant="primary" icon={<FingerprintIcon />} loading={busy}>
            Create passkey
          </Button>
        </form>
      </Screen>
    );

  return (
    <Screen title="Sign in" error={error}>
      <form className="flex flex-col gap-3" onSubmit={run(signIn)}>
        <Button type="submit" variant="primary" icon={<FingerprintIcon />} loading={busy}>
          Sign in with a passkey
        </Button>
        <p className="text-center text-xs text-kumo-subtle">Lost your passkey or on a new device? Ask an admin for a sign-in link.</p>
      </form>
    </Screen>
  );
}

function Screen({ title, error, children }: { title: string; error: string | null; children: ReactNode }) {
  return (
    <main className="grid min-h-screen place-items-center p-4">
      <Card className="flex w-full max-w-sm flex-col gap-4">
        <div className="flex items-center gap-2 font-semibold text-kumo-strong">
          <SparkleIcon weight="fill" className="text-kumo-brand" size={18} />
          PolyStella <span className="font-medium text-kumo-subtle">Constellation</span>
        </div>
        <Text variant="heading" as="h1">
          {title}
        </Text>
        {error ? <Banner variant="error" icon={<WarningCircleIcon />} description={error} /> : null}
        {children}
      </Card>
    </main>
  );
}
