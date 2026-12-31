import { Badge, Button, Collapsible, Loader, Switch, Text } from "@cloudflare/kumo";
import { ArrowsClockwiseIcon, CaretRightIcon, ShuffleIcon, TextAaIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ALL_SOURCES, type ListKind, type Scope, entryKey, scopeKey } from "../../src/index.js";
import type { SameText } from "../../src/server/overview.js";
import { type DifferingFlag, differingFlags, refHere, scopeLabel } from "./describe";
import {
  type EndsUpKind,
  type EntryRow,
  type LayerRole,
  type OpenRow,
  type Pending,
  endsUp,
  endsUpSummary,
  entryState,
  isOff,
  layerStack,
  rowMarkers,
  selectionIn,
  stackSummary,
  stateText,
} from "./glossary-view";
import { isAboutText, sameTextOf } from "./layers";
import { browserStorage, readShowDetails, writeShowDetails } from "./preferences";
import { useGlossary, useStore } from "./state";
import { Card, ReviewNote } from "./ui";

const REF_KIND = { rules: "rule", terms: "term", dnt: "dnt" } as const satisfies Record<ListKind, string>;

/** Whether to show the extra detail on list rows. Remembered per person in this browser. */
export function useShowDetails(): [boolean, (on: boolean) => void] {
  const { email } = useStore().server.me;
  const [on, setOn] = useState(() => readShowDetails(browserStorage(), email));
  return [
    on,
    (next) => {
      setOn(next);
      writeShowDetails(browserStorage(), email, next);
    },
  ];
}

/** The refs that carry a review flag or a pending change. */
export function usePending(): Pending {
  const { reviews } = useStore().server;
  const { drafts } = useGlossary();
  return useMemo(
    () => ({ flagged: new Set(reviews.map((r) => r.ref)), unpublished: new Set(drafts.map((c) => c.ref)) }),
    [reviews, drafts],
  );
}

/**
 * Which row's detail is open, in the view it was opened in. Changing view closes it, so a form never carries an
 * entry into another layer. Closing it puts focus back on the row, or on the list when the row is gone.
 */
export function useRowSelection(view: Scope) {
  const viewKey = scopeKey(view);
  const [open, setOpen] = useState<OpenRow | null>(null);
  const selected = selectionIn(open, viewKey);
  const rows = useRef(new Map<string, HTMLElement>());
  const refs = useRef(new Map<string, (element: HTMLElement | null) => void>());
  const list = useRef<HTMLUListElement>(null);
  const returnTo = useRef<string | null>(null);
  useEffect(() => {
    if (selected !== null || returnTo.current === null) return;
    (rows.current.get(returnTo.current) ?? list.current)?.focus();
    returnTo.current = null;
  }, [selected]);
  // A stale row would reopen when someone comes back to its view.
  useEffect(() => {
    if (open && open.viewKey !== viewKey) setOpen(null);
  }, [open, viewKey]);
  return {
    selected,
    /** `inView` opens the row in the view a button is about to switch to, so that switch doesn't close it. */
    select: (key: string | null, inView: Scope = view) => setOpen(key === null ? null : { key, viewKey: scopeKey(inView) }),
    close: () => {
      returnTo.current = selected;
      setOpen(null);
    },
    list,
    rowRef: (key: string) => {
      const known = refs.current.get(key);
      if (known) return known;
      const ref = (element: HTMLElement | null) => {
        if (element) rows.current.set(key, element);
        else rows.current.delete(key);
      };
      refs.current.set(key, ref);
      return ref;
    },
  };
}

export function ShowDetailsSwitch({ on, onChange, off }: { on: boolean; onChange: (on: boolean) => void; off: number }) {
  return (
    <Switch
      size="sm"
      checked={on}
      onCheckedChange={onChange}
      aria-label={off > 0 ? `Show details, ${off} off` : "Show details"}
      label={<>Show details{off > 0 ? <span className="font-normal text-kumo-subtle"> · {off} off</span> : null}</>}
    />
  );
}

/** Every state is words first, so no badge depends on its colour. */
export function StateBadge({ row, view }: { row: EntryRow; view: Scope }) {
  const { draft } = useStore();
  const state = entryState(row, view);
  const variant = isOff(state) ? "neutral" : state.kind === "from" ? "outline" : "info";
  return <Badge variant={variant}>{stateText(state, draft.projects)}</Badge>;
}

export function MarkerBadges({ row, view, pending }: { row: EntryRow; view: Scope; pending: Pending }) {
  const { needsReview, unpublished } = rowMarkers(row, view, pending);
  return (
    <>
      {needsReview ? <Badge variant="orange">Needs review</Badge> : null}
      {unpublished ? <Badge variant="warning">Unpublished</Badge> : null}
    </>
  );
}

const FLAG_ICON = { ignoreCase: TextAaIcon, inflections: ShuffleIcon, warnOnly: WarningIcon } as const;

function FlagIcon({ flag }: { flag: DifferingFlag }) {
  const Icon = flag.text === "retries" ? ArrowsClockwiseIcon : FLAG_ICON[flag.flag];
  return (
    <span role="img" aria-label={flag.label} title={flag.label} className="inline-flex">
      <Icon size={14} aria-hidden />
    </span>
  );
}

/** Small icons for the matching flags that differ from the default. */
export function FlagIcons({ row }: { row: EntryRow }) {
  if ("ruleId" in row.entry) return null;
  const flags = differingFlags(row.entry);
  if (flags.length === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 text-kumo-subtle">
      {flags.map((flag) => (
        <FlagIcon key={flag.flag} flag={flag} />
      ))}
    </span>
  );
}

/**
 * What every list row says besides its text: markers that need action always, and an off row says it is off.
 * Details add the state and the matching flags.
 */
export function RowBadges({
  row,
  view,
  pending,
  showDetails,
  children,
}: {
  row: EntryRow;
  view: Scope;
  pending: Pending;
  showDetails: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      <MarkerBadges row={row} view={view} pending={pending} />
      {showDetails || row.offBy ? <StateBadge row={row} view={view} /> : null}
      {showDetails ? <FlagIcons row={row} /> : null}
      {children}
    </>
  );
}

/** A list row you open with Enter or Space. */
export function EntryRowButton({
  selected,
  dimmed,
  onSelect,
  rowRef,
  children,
}: {
  selected: boolean;
  dimmed: boolean;
  onSelect: () => void;
  rowRef: (element: HTMLElement | null) => void;
  children: ReactNode;
}) {
  return (
    <li>
      <button
        ref={rowRef}
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className={`w-full cursor-pointer rounded-lg px-3 py-1.5 text-left ${selected ? "bg-kumo-tint ring ring-kumo-line" : "hover:bg-kumo-tint"} ${dimmed ? "opacity-60" : ""}`}
      >
        {children}
      </button>
    </li>
  );
}

/** The list on one side and an entry's detail on the other, stacked in a narrow window. */
export function ListDetail({ list, detail }: { list: ReactNode; detail: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <div className="min-w-0">{list}</div>
      {detail}
    </div>
  );
}

export function EmptyDetail() {
  return (
    <Card className="hidden self-start lg:block">
      <p className="text-sm text-kumo-subtle">Pick an entry to see its value, where it comes from and what you can do with it.</p>
    </Card>
  );
}

/** A section that starts closed. Its trigger is a real button, so screen readers announce open or closed. */
export function Collapse({ title, summary, children }: { title: string; summary: string; children: ReactNode }) {
  return (
    <Collapsible.Root className="mt-3 border-t border-kumo-hairline pt-2">
      <Collapsible.Trigger className="flex w-full items-baseline gap-2 rounded-md py-1 text-left text-sm">
        <CaretRightIcon aria-hidden size={12} className="shrink-0 translate-y-0.5 transition-transform [[data-panel-open]_&]:rotate-90" />
        <span className="font-medium">{title}</span>
        <span className="min-w-0 flex-1 text-kumo-subtle">{summary}</span>
      </Collapsible.Trigger>
      <Collapsible.Panel className="mt-2">{children}</Collapsible.Panel>
    </Collapsible.Root>
  );
}

const ROLE_TEXT: Record<LayerRole, string> = {
  used: "Used",
  unused: "Not used",
  replaced: "Replaced",
  on: "Turned on here",
  off: "Turned off here",
  empty: "Nothing here",
};

function WhyThisValue({ row, view }: { row: EntryRow; view: Scope }) {
  const { draft } = useGlossary();
  const layers = useMemo(() => layerStack(row, view, draft.markers), [row, view, draft.markers]);
  return (
    <Collapse title="Why this value?" summary={stackSummary(row, view, draft.projects)}>
      <p className="text-xs text-kumo-subtle">
        Highest layer first. The first layer that has it is used, unless one above it turned it off.
      </p>
      <ol className="mt-1 flex flex-col">
        {layers.map((layer) => (
          <li
            key={`${layer.scope.project}:${layer.scope.source}:${layer.scope.locale}`}
            className="flex flex-wrap items-baseline gap-x-2 py-1 text-sm"
          >
            <span className="font-medium">{scopeLabel(layer.scope, draft.projects)}</span>
            <span className={layer.role === "empty" ? "text-kumo-subtle" : ""}>{ROLE_TEXT[layer.role]}</span>
            {layer.value ? <span className="min-w-0 basis-full truncate text-kumo-subtle">{layer.value}</span> : null}
          </li>
        ))}
      </ol>
    </Collapse>
  );
}

const ENDS_UP_TEXT: Record<EndsUpKind, string> = {
  uses: "Uses this",
  edited: "Edited",
  off: "Off",
  instead: "Uses a preferred translation instead",
  mixed: "Differs by language",
};

/** Going through a list shouldn't ask for every entry on the way. */
const LOOK_UP_AFTER_MS = 300;

/** What every content source has for the open entry's text, looked up again whenever anything is saved or published. */
function useSameText(row: EntryRow, view: Scope): { found: SameText | null; failed: boolean; retry: () => void } {
  const { server, ask, reload } = useStore();
  const [reply, setReply] = useState<{ to: { path: string; text: string }; found: SameText | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const ref = `${REF_KIND[row.list]}:${row.entry.id}`;
  const text = entryKey(row.entry);
  const query = new URLSearchParams({ entry: ref, project: view.project, locale: view.locale }).toString();
  const question = useMemo(() => ({ path: `/api/glossary/same?${query}`, text }), [query, text, server, attempt]);
  useEffect(() => {
    const stop = new AbortController();
    const timer = setTimeout(() => {
      ask<SameText>(question.path, undefined, stop.signal)
        .then((found) => setReply({ to: question, found }))
        .catch(() => {
          if (!stop.signal.aborted) setReply({ to: question, found: null });
        });
    }, LOOK_UP_AFTER_MS);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [question, ask]);
  const answered = reply?.to === question;
  // The last answer stays while it's looked up again, unless it's about another text than the one on screen.
  const last = reply?.to.path === question.path ? reply.found : null;
  const found = last && isAboutText(last, ref, text) ? last : null;
  return {
    found,
    failed: answered && found === null,
    retry: () => {
      // Someone else may have changed the entry, and only a new overview tells this page.
      void reload();
      setAttempt((n) => n + 1);
    },
  };
}

function WhereThisEndsUp({ row, view }: { row: EntryRow; view: Scope }) {
  const { draft } = useStore();
  const { found, failed, retry } = useSameText(row, view);
  const results = useMemo(() => found && endsUp(row, view, sameTextOf(found, draft)), [row, view, draft, found]);
  if (!results)
    return (
      <div className="mt-3 flex flex-wrap items-baseline gap-2 border-t border-kumo-hairline pt-3 text-sm">
        <span className="font-medium">Where this ends up</span>
        {failed ? (
          <>
            <span className="text-kumo-warning">Couldn't look this up</span>
            <Button size="xs" variant="ghost" onClick={retry}>
              Try again
            </Button>
          </>
        ) : (
          <span className="flex items-center gap-1.5 text-kumo-subtle">
            <Loader size={12} /> Looking it up…
          </span>
        )}
      </div>
    );
  return (
    <Collapse title="Where this ends up" summary={endsUpSummary(results)}>
      <ul className="flex flex-col">
        {results.map((r) => (
          <li key={`${r.project}:${r.source}`} className="flex flex-wrap items-baseline gap-x-2 py-1 text-sm">
            <span className="font-medium">{r.label}</span>
            <span>{ENDS_UP_TEXT[r.kind]}</span>
            {r.detail ? <span className="text-kumo-subtle">{r.detail}</span> : null}
          </li>
        ))}
      </ul>
    </Collapse>
  );
}

/**
 * An entry's detail: what it is and its state, the review banner and what you can do with it first, then the
 * layers behind it, and at project or shared level where each source ends up. `children` is the value and the actions.
 */
export function EntryDetail({
  row,
  view,
  title,
  pending,
  onClose,
  children,
}: {
  row: EntryRow;
  view: Scope;
  title: string;
  pending: Pending;
  onClose: () => void;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // Opening a row from the keyboard would otherwise leave focus in the list, possibly thousands of rows from the detail.
  useEffect(() => heading.current?.focus(), []);
  return (
    <div
      role="region"
      aria-label={`Details for ${title}`}
      className="-m-1 self-start p-1 lg:sticky lg:top-3 lg:max-h-[calc(100vh-1.5rem)] lg:overflow-y-auto"
    >
      <Card>
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1">
            <Text variant="heading" as="h2">
              <span ref={heading} tabIndex={-1} className="break-words outline-none">
                {title}
              </span>
            </Text>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <StateBadge row={row} view={view} />
              <MarkerBadges row={row} view={view} pending={pending} />
            </div>
          </div>
          <Button size="sm" variant="ghost" shape="square" icon={<XIcon />} aria-label="Close details" onClick={onClose} />
        </div>
        <ReviewNote flagRef={refHere(REF_KIND[row.list], row, view)} />
        <div className="mt-3">{children}</div>
        <WhyThisValue row={row} view={view} />
        {view.source === ALL_SOURCES ? <WhereThisEndsUp row={row} view={view} /> : null}
      </Card>
    </div>
  );
}
