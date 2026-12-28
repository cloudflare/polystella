import { Badge, Banner, Button, ClipboardText, Dialog, DropdownMenu, Loader, Text } from "@cloudflare/kumo";
import {
  ArrowCounterClockwiseIcon,
  DownloadSimpleIcon,
  MinusCircleIcon,
  PlusCircleIcon,
  TrashIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type ComponentProps, type ReactNode, useEffect } from "react";
import {
  ALL_LOCALES,
  type ListKind,
  type Marker,
  type OffReason,
  SHARED,
  type Scope,
  type Version,
  entityRef,
  sameScope,
} from "../../src/index.js";
import { type DiffLine, entryStateAction, markerFor } from "./describe";
import { canKeep } from "./sources";
import { newId, useGlossary, useStore } from "./state";

/** Lowest priority first, so the override grid reads top-left to bottom-right like layers stacking up. */
export const LISTS: { kind: ListKind; label: string }[] = [
  { kind: "rules", label: "Rules" },
  { kind: "dnt", label: "Do not translate" },
  { kind: "terms", label: "Preferred translations" },
];

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-xl bg-kumo-base p-4 ring ring-kumo-hairline ${className}`}>{children}</section>;
}

export function SectionHeader({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-3">
      <div className="min-w-0 flex-1 basis-64">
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

/** The last error, whatever failed. */
export function ErrorBanner({ className = "" }: { className?: string }) {
  const { error, setError } = useStore();
  return error ? (
    <div className={`rounded-lg bg-kumo-base ${className}`}>
      <Banner
        variant="error"
        role="alert"
        icon={<WarningCircleIcon />}
        title="Something went wrong"
        description={error}
        action={<Button size="sm" variant="ghost" shape="square" icon={<XIcon />} aria-label="Dismiss" onClick={() => setError(null)} />}
      />
    </div>
  ) : null;
}

/** A button that does nothing while `waiting` or `disabled`, but keeps the focus, which Kumo's own `disabled` and `loading` drop. */
export function WaitButton({
  waiting,
  disabled = false,
  onClick,
  className = "",
  icon,
  ...props
}: ComponentProps<typeof Button> & { waiting: boolean }) {
  const off = waiting || disabled;
  return (
    <Button
      {...props}
      className={off ? `cursor-default opacity-50 ${className}` : className}
      icon={waiting ? <Loader size={14} /> : icon}
      aria-disabled={off}
      aria-busy={waiting}
      onClick={(e) => {
        if (!off) onClick?.(e);
      }}
    />
  );
}

/** For a dialog that saves, which covers the page's own error. Opening it clears an earlier one, closing it its own. */
export function DialogError() {
  const { setError } = useStore();
  useEffect(() => {
    setError(null);
    return () => setError(null);
  }, [setError]);
  return <ErrorBanner className="mt-4" />;
}

/** Downloads the published glossary of one project (or the shared layers) and locale in each export format. */
/** Exports serve a project's default source; `source` names it in the menu when the project has several. */
export function ExportMenu({ project, locale, source }: { project: string; locale: string; source?: string | undefined }) {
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
          <DropdownMenu.Label>
            What's published · {source ? `${source} · ` : ""}
            {locale}
          </DropdownMenu.Label>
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

export { plural } from "./describe";

type Row = { entry: Version; markers: Marker[]; offBy?: OffReason | undefined };

/** Turns an inherited entry off or on in the open layer, or resets this layer's marker. */
export function EntryStateButton({ list, row }: { list: ListKind; row: Row }) {
  const { view, save, remove } = useStore();
  const action = entryStateAction(row, view);
  if (!action) return null;
  if (action.kind === "reset") {
    return (
      <Button
        size="xs"
        variant="ghost"
        icon={<ArrowCounterClockwiseIcon />}
        onClick={() => void remove(entityRef({ kind: "marker", value: action.marker }))}
      >
        Reset
      </Button>
    );
  }
  return (
    <Button
      size="xs"
      variant="ghost"
      icon={action.kind === "off" ? <MinusCircleIcon /> : <PlusCircleIcon />}
      onClick={() => void save({ kind: "marker", value: markerFor(newId(), list, row.entry, view, action.kind) })}
    >
      {action.kind === "off" ? "Turn off here" : "Turn on here"}
    </Button>
  );
}

/** The server's flag on what this layer holds: what it builds on changed since it was published. */
export function ReviewNote({ flagRef }: { flagRef: string | undefined }) {
  const { server, act, remove } = useStore();
  const { workspace } = useGlossary();
  const flag = server.reviews.find((r) => r.ref === flagRef);
  if (!flag) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 rounded-lg bg-kumo-warning-tint p-2 text-xs text-kumo-warning">
      <span className="flex-1">
        {flag.reason === "unmatched"
          ? "Needs review: nothing inherited matches this any more."
          : "Needs review: what this layer inherits changed since this was published."}
      </span>
      {canKeep(workspace, flag.ref, server.me.grants, server.retiredSources) ? (
        <Button size="xs" variant="secondary" onClick={() => void act("/api/reviews/keep", { flags: [flag] })}>
          Keep mine
        </Button>
      ) : null}
      {/* With nothing inherited left, removing your own version would delete the entry, not restore a parent. */}
      {flag.reason === "changed" || flag.ref.startsWith("marker:") ? (
        <Button size="xs" variant="ghost" onClick={() => void remove(flag.ref)}>
          Use parent
        </Button>
      ) : null}
    </div>
  );
}

/** This layer's markers that link to nothing inherited, so they show in no row. */
export function UnmatchedMarkers({
  list,
  rows,
  nameOf,
}: {
  list: ListKind;
  rows: { markers: Marker[] }[];
  nameOf?: (key: string) => string;
}) {
  const { view, remove } = useStore();
  const { draft } = useGlossary();
  const linked = new Set(rows.flatMap((r) => r.markers.map((m) => m.id)));
  const unmatched = draft.markers.filter((m) => m.list === list && sameScope(m.scope, view) && !linked.has(m.id));
  if (unmatched.length === 0) return null;
  return (
    <div className="mt-4 border-t border-kumo-hairline pt-3">
      <p className="text-sm font-medium">
        Turned on or off here <span className="font-normal text-kumo-subtle">· these change nothing right now</span>
      </p>
      <ul className="mt-1 flex flex-col">
        {unmatched.map((m) => (
          <li key={m.id} className="py-1 text-sm">
            <div className="flex items-center gap-2">
              <span className="flex-1 text-kumo-subtle">
                {nameOf ? nameOf(m.key) : m.key} · {m.state}
              </span>
              <Button size="xs" variant="ghost" icon={<TrashIcon />} onClick={() => void remove(entityRef({ kind: "marker", value: m }))}>
                Delete
              </Button>
            </div>
            <ReviewNote flagRef={entityRef({ kind: "marker", value: m })} />
          </li>
        ))}
      </ul>
    </div>
  );
}
