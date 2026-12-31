import { Badge, Banner, Button, Checkbox, Collapsible, Loader } from "@cloudflare/kumo";
import { CaretDownIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { type ReactNode, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ALL_LOCALES, SHARED, type Scope, sameScope, scopeKey } from "../../src/index.js";
import { HEADLINES_AT_ONCE } from "../../src/labels.js";
import type { FullDraft, Headline } from "../../src/server/drafts.js";
import { changeDiff, formatTime } from "./describe";
import { loadHeadlines } from "./draft-list";
import { personName, useStore } from "./state";
import { HttpError, messageOf } from "./sync";
import { type Line, type Seen, type Ticks, clickLine, draftsOf, lineBox, namesText, rowOrder, tickFor, withTicks, without } from "./ticks";
import { Diff, WaitButton, plural } from "./ui";

/** What a person should know about drafts, by ref. */
export interface Marks {
  ticked: ReadonlySet<string>;
  changed: ReadonlySet<string>;
  added: ReadonlySet<string>;
  needsApproval: ReadonlySet<string>;
  /** The removal that discards a draft. */
  discarded: ReadonlyMap<string, string>;
}

interface Shared {
  marks: Marks;
  busy: boolean;
  setTicks: (next: (ticks: Ticks) => Ticks) => void;
  onDiscard: (draft: Seen) => void;
  /** A draft turned out to be gone or newer than the list says. */
  onBehind: () => void;
}

/** One line for each glossary with changes. Opening it shows its headlines, and opening a headline the whole draft. */
export const DraftLines = memo(function DraftLines({ lines, open, ...shared }: Shared & { lines: Line[]; open: Scope | null }) {
  const [headlines, setHeadlines] = useState<ReadonlyMap<string, Headline>>(new Map());
  const add = useCallback((some: Headline[]) => setHeadlines((prev) => new Map([...prev, ...some.map((h) => [h.ref, h] as const)])), []);
  return (
    <div>
      {lines.map((line) => (
        <GlossaryLine
          key={scopeKey(line.scope)}
          line={line}
          isOpenInApp={open !== null && sameScope(line.scope, open)}
          headlines={headlines}
          add={add}
          {...shared}
        />
      ))}
    </div>
  );
});

type LineProps = Shared & { line: Line; headlines: ReadonlyMap<string, Headline>; add: (headlines: Headline[]) => void };

function GlossaryLine({ isOpenInApp, ...props }: LineProps & { isOpenInApp: boolean }) {
  const { line, marks, setTicks } = props;
  const { server, label } = useStore();
  const { scope } = line;
  const name = label(scope);
  const box = lineBox(line, marks.ticked, marks.discarded);
  const refs = line.drafts.map(([ref]) => ref);
  const count = (some: { has: (ref: string) => boolean }) => refs.filter((ref) => some.has(ref)).length;
  const reasons = new Map<string, number>();
  for (const ref of refs) {
    const why = marks.discarded.get(ref);
    if (why) reasons.set(why, (reasons.get(why) ?? 0) + 1);
  }
  const warnings: [number, string][] = [
    [line.conflicts.length, "published over"],
    [count(marks.changed), "changed since you opened this"],
    [count(marks.added), "new since you opened this"],
    ...[...reasons].map(([why, n]): [number, string] => [n, why.charAt(0).toLowerCase() + why.slice(1)]),
  ];
  return (
    <Item
      checkbox={
        <Checkbox
          aria-label={`Include ${line.drafts.length === 1 ? "the change" : `all ${plural(line.drafts.length, "change")}`} in ${name}`}
          checked={box.state === "all"}
          indeterminate={box.state === "some"}
          disabled={box.state === "off"}
          onCheckedChange={() => setTicks((ticks) => clickLine(ticks, line, box))}
        />
      }
      title={name}
      beside={
        <>
          <span className="text-sm text-kumo-subtle">
            {plural(line.drafts.length, "change")} by {namesText(line.by.map((email) => personName(server, email)))}
          </span>
          {isOpenInApp ? <Badge variant="secondary">Open in the app</Badge> : null}
          {count(marks.needsApproval) > 0 ? <Badge variant="purple">Needs a publisher</Badge> : null}
          {warnings.map(([n, what]) =>
            n > 0 ? (
              <Badge key={what} variant="warning">
                {n.toLocaleString("en")} {what}
              </Badge>
            ) : null,
          )}
          <span className="flex-1" />
          {scope.project === SHARED ? (
            <span className="text-xs text-kumo-subtle">
              Shared with every project{scope.locale === ALL_LOCALES ? "" : ` that has ${scope.locale}`}
            </span>
          ) : null}
          {box.state === "some" ? (
            <span className="text-xs text-kumo-subtle">
              {box.ticked.toLocaleString("en")} of {box.total.toLocaleString("en")} ticked
            </span>
          ) : null}
        </>
      }
    >
      <DraftRows {...props} />
    </Item>
  );
}

/** A checkbox beside a title that opens what's below it. What's inside is only there while it's open. */
function Item({
  checkbox,
  title,
  beside,
  focus = false,
  onOpen,
  children,
}: {
  checkbox: ReactNode;
  title: string;
  beside: ReactNode;
  /** Takes the focus when it appears. */
  focus?: boolean;
  onOpen?: (open: boolean) => void;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus) trigger.current?.focus();
    // Only when it appears.
  }, []);
  return (
    <div className="flex items-start gap-3 border-t border-kumo-hairline py-2 first:border-t-0">
      <span className="flex pt-0.5">{checkbox}</span>
      <Collapsible.Root className="min-w-0 flex-1" onOpenChange={onOpen}>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <Collapsible.Trigger
            ref={trigger}
            className="-ml-1 flex max-w-full items-baseline gap-1.5 rounded px-1 text-left font-medium hover:bg-kumo-tint"
          >
            <CaretDownIcon aria-hidden size={12} className="shrink-0 transition-transform [[data-panel-open]_&]:rotate-180" />
            <span className="min-w-0 break-words">{title}</span>
          </Collapsible.Trigger>
          {beside}
        </div>
        <Collapsible.Panel>{children}</Collapsible.Panel>
      </Collapsible.Root>
    </div>
  );
}

function DraftRows({ line, headlines, add, marks, ...shared }: LineProps) {
  const { ask } = useStore();
  const { onBehind } = shared;
  const [count, setCount] = useState(HEADLINES_AT_ONCE);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [focusOn, setFocusOn] = useState<string | null>(null);
  const drafts = useMemo(() => new Map(draftsOf(line).map((d) => [d.ref, d])), [line]);
  const conflicts = useMemo(() => new Set(line.conflicts), [line]);
  const shown = useRef<string[]>([]);
  const order = rowOrder(line, shown.current, new Set([...conflicts, ...marks.changed, ...marks.added]));
  const refs = order.slice(0, count);
  const known = useRef(headlines);
  useEffect(() => {
    shown.current = refs;
    known.current = headlines;
  });

  const wanted = JSON.stringify(refs.map((ref) => [ref, drafts.get(ref)?.version]));
  useEffect(() => {
    const stop = new AbortController();
    setError(null);
    loadHeadlines(ask, JSON.parse(wanted) as [string, string][], known.current, add, stop.signal).then(
      (current) => current || onBehind(),
      (e: unknown) => stop.signal.aborted || setError(messageOf(e)),
    );
    return () => stop.abort();
  }, [ask, wanted, attempt, add, onBehind]);

  const missing = refs.filter((ref) => !headlines.has(ref)).length;
  const loading = missing > 0 && error === null;
  const left = order.length - refs.length;
  return (
    <div className="my-2 border-l-2 border-kumo-fill pl-4">
      {refs.map((ref) => {
        const now = drafts.get(ref);
        const headline = headlines.get(ref);
        return now && headline ? (
          <DraftRow
            key={ref}
            now={now}
            headline={headline}
            isTicked={marks.ticked.has(ref)}
            isChanged={marks.changed.has(ref)}
            isNew={marks.added.has(ref)}
            isConflict={conflicts.has(ref)}
            needsApproval={marks.needsApproval.has(ref)}
            discardedBy={marks.discarded.get(ref)}
            focus={ref === focusOn}
            {...shared}
          />
        ) : null;
      })}
      {error ? <LoadError title="Couldn't load these changes" error={error} retry={() => setAttempt((n) => n + 1)} /> : null}
      {loading && count === HEADLINES_AT_ONCE ? <Loading what="Loading the changes…" /> : null}
      {left > 0 || (loading && count > HEADLINES_AT_ONCE) ? (
        <div className="flex items-center gap-2 pt-2 pb-1">
          <WaitButton
            size="sm"
            waiting={missing > 0}
            onClick={() => {
              setFocusOn(order[count] ?? null);
              setCount(count + HEADLINES_AT_ONCE);
            }}
          >
            {left > 0 ? `Show ${Math.min(HEADLINES_AT_ONCE, left)} more` : "Loading…"}
          </WaitButton>
          <span className="text-xs text-kumo-subtle">
            {(refs.length - missing).toLocaleString("en")} of {order.length.toLocaleString("en")} shown
          </span>
        </div>
      ) : null}
    </div>
  );
}

type RowProps = Omit<Shared, "marks"> & {
  now: Seen;
  headline: Headline;
  isTicked: boolean;
  isChanged: boolean;
  isNew: boolean;
  isConflict: boolean;
  needsApproval: boolean;
  discardedBy: string | undefined;
  focus: boolean;
};

const DraftRow = memo(function DraftRow({
  now,
  headline,
  isTicked,
  isChanged,
  isNew,
  isConflict,
  needsApproval,
  discardedBy,
  focus,
  busy,
  setTicks,
  onDiscard,
  onBehind,
}: RowProps) {
  const { server } = useStore();
  const [whole, setWhole] = useState<FullDraft | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const readable = tickFor(now, headline, isOpen && whole ? whole.draft : null);
  return (
    <Item
      focus={focus}
      onOpen={setIsOpen}
      checkbox={
        <Checkbox
          aria-label={`Include ${headline.title}`}
          checked={isTicked && discardedBy === undefined}
          disabled={discardedBy !== undefined || (!isTicked && !readable)}
          onCheckedChange={() => {
            if (isTicked) setTicks((ticks) => without(ticks, new Set([now.ref])));
            else if (readable) setTicks((ticks) => withTicks(ticks, [readable]));
          }}
        />
      }
      title={headline.title}
      beside={
        <>
          <Badge variant="neutral">{headline.kind}</Badge>
          {needsApproval ? <Badge variant="purple">Needs a publisher</Badge> : null}
          {isChanged ? <Badge variant="warning">Changed since you opened this</Badge> : null}
          {isNew ? <Badge variant="warning">New since you opened this</Badge> : null}
          {discardedBy ? <Badge variant="warning">{discardedBy}</Badge> : null}
          {isConflict ? <Badge variant="warning">Published over</Badge> : null}
          <span className="flex-1" />
          <span className="text-xs text-kumo-subtle">
            {personName(server, headline.by)}, {formatTime(headline.at)}
          </span>
          <Button size="xs" variant="ghost" disabled={busy || !readable} onClick={() => readable && onDiscard(readable)}>
            Discard
          </Button>
        </>
      }
    >
      <WholeDraft now={now} whole={whole} show={setWhole} onBehind={onBehind} />
    </Item>
  );
});

function WholeDraft({
  now,
  whole,
  show,
  onBehind,
}: {
  now: Seen;
  whole: FullDraft | null;
  show: (draft: FullDraft) => void;
  onBehind: () => void;
}) {
  const { ask, label } = useStore();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const has = whole?.draft.version;
  useEffect(() => {
    if (has === now.version) return;
    const stop = new AbortController();
    setError(null);
    ask<FullDraft>(`/api/drafts/${encodeURIComponent(now.ref)}`, undefined, stop.signal).then(
      (answer) => {
        if (stop.signal.aborted) return;
        show(answer);
        if (answer.draft.version !== now.version) onBehind();
      },
      (e: unknown) => {
        if (stop.signal.aborted) return;
        setError(messageOf(e));
        if (e instanceof HttpError && e.code === "DRAFT_NOT_FOUND") onBehind();
      },
    );
    return () => stop.abort();
  }, [ask, now, attempt, show, onBehind]);

  return (
    <>
      {whole?.overrides ? <p className="mt-1 text-sm text-kumo-subtle">Overrides the one in {label(whole.overrides)}.</p> : null}
      {whole ? <Diff lines={changeDiff(whole.draft)} /> : null}
      {error ? (
        <LoadError title="Couldn't load this change" error={error} retry={() => setAttempt((n) => n + 1)} />
      ) : has === now.version ? null : (
        <Loading what="Loading the change…" />
      )}
    </>
  );
}

export const Loading = ({ what }: { what: string }) => (
  <p role="status" className="flex items-center gap-2 py-2 text-sm text-kumo-subtle">
    <Loader size="sm" /> {what}
  </p>
);

export const LoadError = ({ title, error, retry }: { title: string; error: string; retry: () => void }) => (
  <Banner
    className="my-2"
    size="sm"
    variant="error"
    role="alert"
    icon={<WarningCircleIcon />}
    title={title}
    description={error}
    action={
      <Button size="sm" onClick={retry}>
        Try again
      </Button>
    }
  />
);
