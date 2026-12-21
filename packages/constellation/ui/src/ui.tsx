import { Badge, Button, ClipboardText, Dialog, DropdownMenu, Text } from "@cloudflare/kumo";
import { DownloadSimpleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { ALL_LOCALES, type ListKind, SHARED, type Scope } from "../../src/index.js";
import type { DiffLine } from "./describe";
import { useStore } from "./state";

/** Lowest priority first, so the override grid reads top-left to bottom-right like layers stacking up. */
export const LISTS: { kind: ListKind; label: string }[] = [
  { kind: "rules", label: "Rules" },
  { kind: "dnt", label: "Do not translate" },
  { kind: "terms", label: "Terminology" },
];

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-xl bg-kumo-base p-4 ring ring-kumo-hairline ${className}`}>{children}</section>;
}

export function SectionHeader({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-3">
      <div className="min-w-0 flex-1">
        <Text variant="heading" as="h2">
          {title}
        </Text>
        {sub ? <p className="mt-0.5 text-sm text-kumo-subtle">{sub}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function ScopeBadge({ scope, label }: { scope: Scope; label?: string }) {
  const store = useStore();
  const variant = scope.project !== SHARED ? "teal" : scope.locale === ALL_LOCALES ? "blue" : "neutral";
  return <Badge variant={variant}>{label ?? store.label(scope)}</Badge>;
}

export function Stat({ value, label }: { value: ReactNode; label: string }) {
  return (
    <div>
      <div className="text-lg font-semibold text-kumo-strong tabular-nums">{value}</div>
      <div className="text-xs text-kumo-subtle">{label}</div>
    </div>
  );
}

export function Diff({ lines }: { lines: DiffLine[] }) {
  if (lines.length === 0) return <p className="mt-2 text-sm text-kumo-subtle">No visible difference.</p>;
  return (
    <div className="mt-2 overflow-hidden rounded-lg text-sm ring ring-kumo-hairline">
      {lines.map((l, i) => (
        <div
          key={i}
          className={`flex gap-2 px-3 py-1.5 ${l.sign === "+" ? "bg-kumo-success-tint" : "bg-kumo-danger-tint text-kumo-danger"}`}
        >
          <span className="font-mono text-kumo-subtle">{l.sign}</span>
          <span className="min-w-0 break-words whitespace-pre-wrap">{l.text}</span>
        </div>
      ))}
    </div>
  );
}

const AVATAR_COLORS = [
  "bg-kumo-badge-teal",
  "bg-kumo-badge-purple",
  "bg-kumo-badge-blue",
  "bg-kumo-badge-green",
  "bg-kumo-badge-orange",
  "bg-kumo-badge-red",
];

const hash = (s: string): number => [...s].reduce((h, c) => (h * 31 + (c.codePointAt(0) ?? 0)) >>> 0, 0);

export function Avatar({ email, name }: { email: string; name: string }) {
  const color = AVATAR_COLORS[hash(email) % AVATAR_COLORS.length];
  return (
    <span className={`grid shrink-0 place-items-center rounded-full font-semibold text-white ${color} size-7 text-xs`} title={email}>
      {name.slice(0, 2).toUpperCase()}
    </span>
  );
}

/** Downloads the published glossary of one project (or the shared layers) and locale in each export format. */
export function ExportMenu({ project, locale }: { project: string; locale: string }) {
  const { server, download } = useStore();
  const formats = server.formats.filter((f) => f.export);
  if (formats.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Button size="sm" icon={<DownloadSimpleIcon />}>
            Export
          </Button>
        }
      />
      <DropdownMenu.Content>
        <DropdownMenu.Group>
          <DropdownMenu.Label>What's published · {locale}</DropdownMenu.Label>
          {formats.map((f) => (
            <DropdownMenu.Item
              key={f.id}
              onClick={() => void download(`/api/export?${new URLSearchParams({ format: f.id, project, locale })}`)}
            >
              {f.label}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Group>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

export interface SignInLink {
  title: string;
  url: string;
}

/** Shows a sign-in link from POST /api/auth/links, for an invite, a lost passkey or another device. */
export function LinkDialog({ link, onClose }: { link: SignInLink | null; onClose: () => void }) {
  return (
    <Dialog.Root open={link !== null} onOpenChange={(open) => !open && onClose()}>
      <Dialog className="p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold">{link?.title}</Dialog.Title>
        <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
          Whoever opens it can create a passkey and sign in, so only send it to that person. It works once and expires in 7 days.
        </Dialog.Description>
        <div className="mt-4">{link ? <ClipboardText size="sm" text={link.url} /> : null}</div>
        <div className="mt-6 flex justify-end">
          <Dialog.Close render={<Button variant="primary">Done</Button>} />
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
