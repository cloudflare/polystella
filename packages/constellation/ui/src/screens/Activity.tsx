import { Badge, Banner, Button, Input, Loader, Tabs } from "@cloudflare/kumo";
import { CaretDownIcon, CaretRightIcon, InfoIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { type ActivityType, type RequestStatus, SERVICE_ACCOUNT_PREFIX, canPublish } from "../../../src/index.js";
import { REQUEST_CLOSED } from "../../../src/requests.js";
import type { OpenedRequest } from "../../../src/server/drafts.js";
import type { ConstellationOverview } from "../../../src/server/index.js";
import type { RequestPreview } from "../../../src/server/preview.js";
import { requestLabel } from "../../../src/server/removal-text.js";
import { RemovalImpact } from "../RemovalImpact";
import { changeDiff, formatTime } from "../describe";
import { pinWarnings } from "../preview";
import { Expander, PreviewArea, SourceSummary } from "../SourceSummary";
import { credentialNote } from "../sources";
import { personName, useStore } from "../state";
import { summaryOf } from "../summary";
import { HttpError, messageOf } from "../sync";
import { Avatar, Card, Diff, ScopeBadge, SectionHeader, WaitButton, plural } from "../ui";
import { usePreview } from "../usePreview";

const TYPE_LABEL: Record<ActivityType, [string, "purple" | "green" | "blue" | "neutral"]> = {
  request: ["Approval", "purple"],
  publish: ["Publish", "green"],
  delivery: ["Delivery", "neutral"],
  people: ["People", "blue"],
  models: ["Models", "neutral"],
};

const STATUS: Record<RequestStatus, [string, "info" | "success" | "warning" | "neutral"]> = {
  pending: ["Waiting for a publisher", "info"],
  approved: ["Approved", "success"],
  changes: ["Changes requested", "warning"],
  withdrawn: ["Withdrawn", "neutral"],
  closed: ["Closed", "neutral"],
};

type Filter = "all" | ActivityType;

// Marked by who acted, never by name: anyone can pick a name that reads like a service account.
const ServiceAccountBadge = ({ by }: { by: string }) =>
  by.startsWith(SERVICE_ACCOUNT_PREFIX) ? <Badge variant="info">Service account</Badge> : null;

export function Activity() {
  const { server } = useStore();
  const [filter, setFilter] = useState<Filter>("all");
  const [closedId, setClosedId] = useState<string | null>(null);
  const notice = useRef<HTMLDivElement>(null);
  // The card goes away with the button that had focus, and the notice can be far above it.
  useEffect(() => {
    if (closedId) notice.current?.focus();
  }, [closedId]);
  const pending = server.requests.filter((r) => r.status === "pending");
  const closed = server.requests.find((r) => r.id === closedId);
  const count = (f: Filter) => server.events.filter((e) => f === "all" || e.type === f).length;

  return (
    <Card>
      <SectionHeader title="Activity" sub="Approvals, publishes, delivery changes and source fetches, newest first." />
      {/* Always there, so screen readers announce the banner: the card it's about is gone once the list refreshes. */}
      <div ref={notice} role="status" tabIndex={-1}>
        {closedId ? (
          <Banner
            className="mt-3"
            size="sm"
            icon={<InfoIcon />}
            title={REQUEST_CLOSED}
            description={
              closed?.status === "pending"
                ? "Refreshing the list."
                : closed &&
                  `${requestLabel(server, closed)}: ${STATUS[closed.status][0]}${closed.settledBy ? ` by ${personName(server, closed.settledBy)}` : ""}.`
            }
            action={
              <Button size="sm" variant="ghost" shape="square" icon={<XIcon />} aria-label="Dismiss" onClick={() => setClosedId(null)} />
            }
          />
        ) : null}
      </div>
      <div className="mt-3 flex flex-col gap-2">
        {pending.map((r) => (
          <RequestCard key={r.id} request={r} onClosed={() => setClosedId(r.id)} />
        ))}
      </div>
      <Tabs
        className="mt-4"
        variant="segmented"
        size="sm"
        value={filter}
        onValueChange={(v) => setFilter(v as Filter)}
        tabs={(
          [
            ["all", "All"],
            ["request", "Approvals"],
            ["publish", "Publishes"],
            ["delivery", "Delivery"],
            ["people", "People"],
            ["models", "Models"],
          ] as const
        ).map(([value, text]) => ({
          value,
          label: (
            <span>
              {text} <span className="text-kumo-subtle tabular-nums">{count(value)}</span>
            </span>
          ),
        }))}
      />
      <ul className="mt-2">
        {server.events
          .filter((e) => filter === "all" || e.type === filter)
          .map((e) => {
            const request = e.requestId ? server.requests.find((r) => r.id === e.requestId) : undefined;
            const status = request ? STATUS[request.status] : e.type === "publish" ? (["Published", "success"] as const) : undefined;
            const through = credentialNote(server.credentials, e.credential);
            return (
              <li
                key={e.id}
                className="grid gap-x-3 gap-y-1 border-t border-kumo-hairline py-2.5 first:border-t-0 sm:grid-cols-[4.5rem_6.5rem_1fr_auto]"
              >
                <span className="pt-0.5 text-xs text-kumo-subtle tabular-nums">{formatTime(e.at)}</span>
                <span>
                  <Badge variant={TYPE_LABEL[e.type][1]}>{TYPE_LABEL[e.type][0]}</Badge>
                </span>
                <div className="min-w-0">
                  <div className="font-medium">
                    {e.title} <ServiceAccountBadge by={e.by} />
                  </div>
                  {e.detail ? <div className="text-sm text-kumo-subtle">{e.detail}</div> : null}
                  {through ? <div className="text-xs text-kumo-subtle">{through}</div> : null}
                </div>
                <div className="flex flex-col items-start gap-1 sm:items-end">
                  {status ? <Badge variant={status[1]}>{status[0]}</Badge> : null}
                </div>
              </li>
            );
          })}
      </ul>
      {server.events.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">Nothing has happened yet.</p> : null}
    </Card>
  );
}

const isClosed = (error: unknown): boolean => error instanceof HttpError && error.code === "REQUEST_CLOSED";

const MOVED = "This now publishes something else";

/** Starts closed: its changes load the first time it's opened. `onClosed` runs when someone else had settled it by then. */
function RequestCard({ request, onClosed }: { request: ConstellationOverview["requests"][number]; onClosed: () => void }) {
  const { server, act, read, reload, setError, label } = useStore();
  const [open, setOpen] = useState(false);
  // A pending request's changes never change, so once loaded they stay right.
  const [loaded, setLoaded] = useState<OpenedRequest["changes"] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const detailId = useId();
  const changes = open ? loaded : null;
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const me = server.me;
  const author = server.people.find((p) => p.email === request.by);
  const authorName = personName(server, request.by);
  const mine = request.by === me.email;
  const retired = server.retiredSources;
  const canApprove = !mine && request.scopes.every((s) => canPublish(me.grants, s, retired));
  // Worked out against what's published now: inherited entries may have moved since the request was made.
  const preview = usePreview<RequestPreview>(changes && !busy ? JSON.stringify({ request: request.id }) : null, {
    onError: (error) => {
      if (isClosed(error)) onClosed();
    },
  });
  const shown = preview.last;
  const removes = shown?.removes ?? null;
  const cantApprove =
    removes && removes.blockedBy.length > 0
      ? `Approving it would remove part of ${removes.blockedBy.join(", ")}. Withdraw or send back ${removes.blockedBy.length === 1 ? "that request" : "those requests"} first.`
      : removes && removes.needs.length > 0
        ? `You can't publish ${removes.needs.join(", ")}, which approving this removes.`
        : null;
  const blocked = [...new Set(request.scopes.filter((s) => !canPublish(author?.grants ?? [], s, retired)).map(label))];
  const conflicts = (changes ?? []).filter((c) => shown?.conflicts.includes(c.ref));
  const summary = useMemo(() => shown && summaryOf(shown, server.workspace.projects), [shown, server.workspace.projects]);
  // Kept between renders: a request can hold thousands of changes, and typing a comment shouldn't redraw them all.
  const changeList = useMemo(
    () =>
      changes && (
        <ul className="mt-2 flex flex-col gap-1.5">
          {changes.map((c) => {
            return (
              <li key={c.id} className="text-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  {c.title}
                  <Badge variant="neutral">{c.kind}</Badge>
                  <ScopeBadge scope={c.scope} />
                </div>
                <Diff lines={changeDiff(c)} />
              </li>
            );
          })}
        </ul>
      ),
    [changes],
  );
  const pinned = shown ? pinWarnings(shown.sources, server) : [];
  const moved = shown?.moved ?? false;
  const settle = async (action: string, body: object = {}) => {
    setBusy(true);
    await act(`/api/requests/${request.id}/${action}`, body, (message, error) => (isClosed(error) ? onClosed() : setError(message)));
    setBusy(false);
  };
  const load = () => {
    setLoadError(null);
    read<OpenedRequest>(`/api/requests/${request.id}`).then(
      ({ status, changes }) => {
        if (status === "pending") return setLoaded(changes);
        onClosed();
        void reload();
      },
      (e: unknown) => setLoadError(messageOf(e)),
    );
  };
  const sendBack = () => {
    if (comment.trim() !== "" && !busy) void settle("return", { comment: comment.trim() });
  };

  return (
    <div className="rounded-xl bg-kumo-info-tint p-3 ring ring-kumo-info/25">
      <div className="flex flex-wrap items-start gap-2.5">
        <Avatar email={request.by} name={authorName} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-kumo-strong">
            {mine ? "You asked" : `${authorName} asks`} to publish {plural(request.changeCount, "change")}{" "}
            <ServiceAccountBadge by={request.by} />
          </div>
          <div className="text-sm text-kumo-subtle">
            {formatTime(request.at)}
            {request.note ? ` · “${request.note}”` : ""}
          </div>
        </div>
        <Badge variant={canApprove ? "purple" : "warning"}>{canApprove ? "Needs your approval" : "Waiting for a publisher"}</Badge>
      </div>
      <Button
        ref={toggle}
        className="mt-2"
        size="sm"
        icon={open ? <CaretDownIcon /> : <CaretRightIcon />}
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => {
          setOpen(!open);
          if (!open && !loaded) load();
        }}
      >
        Review changes
      </Button>
      <div id={detailId}>
        <div role="status">
          {open && !loaded && !loadError ? (
            <p className="mt-2 flex items-center gap-2 text-sm text-kumo-subtle">
              <Loader size="sm" /> Loading the changes…
            </p>
          ) : null}
        </div>
        {open && loadError ? (
          <Banner
            className="mt-2"
            size="sm"
            variant="error"
            role="alert"
            icon={<WarningCircleIcon />}
            title="Couldn't load this request's changes"
            description={loadError}
            action={
              <Button
                size="sm"
                onClick={() => {
                  // This button goes away with the error, and the focus shouldn't go with it.
                  toggle.current?.focus();
                  load();
                }}
              >
                Try again
              </Button>
            }
          />
        ) : null}
        {changes ? (
          <>
            <PreviewArea
              preview={preview}
              result={moved ? MOVED : `Publishes ${plural((shown?.sources ?? []).filter((s) => s.release).length, "release")}`}
            >
              {moved ? (
                <Banner
                  className="mt-2"
                  size="sm"
                  variant="alert"
                  icon={<WarningCircleIcon />}
                  title={MOVED}
                  description={
                    removes
                      ? `What this removes changed since ${mine ? "you" : authorName} asked. The edits are the same; check what approving it now removes below.`
                      : `Inherited entries or inflection rules changed since ${mine ? "you" : authorName} asked. The edits are the same; check what they now do below before approving.`
                  }
                />
              ) : null}
              {summary ? (
                <div className="mt-2 rounded-lg bg-kumo-base p-2 ring ring-kumo-hairline">
                  {/* Remounted for every recomputed preview, so a moved diff shows open and confirming means having seen it. */}
                  <SourceSummary key={shown?.confirm} summary={summary} open={moved} />
                  {removes ? (
                    <div className="mt-2 border-t border-kumo-hairline pt-2">
                      <RemovalImpact removes={removes} />
                    </div>
                  ) : null}
                </div>
              ) : null}
              {pinned.length > 0 ? (
                <Expander
                  label={`${plural(pinned.length, "pinned source")} won't get the new release on ${pinned.length === 1 ? "its" : "their"} own`}
                >
                  {pinned.map((p) => (
                    <p key={`${p.project}/${p.source}`} className="flex items-start gap-2 py-1 text-sm">
                      <WarningCircleIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />
                      {summary?.rows.find((r) => r.project === p.project && r.source === p.source)?.name} is pinned to {p.pin}, so it won't
                      get release {p.next} on its own.
                    </p>
                  ))}
                </Expander>
              ) : null}
            </PreviewArea>
            {changeList}
            {conflicts.length > 0 ? (
              <Banner
                className="mt-2"
                size="sm"
                variant="alert"
                icon={<WarningCircleIcon />}
                title="Someone published over part of this"
                description={`${conflicts.map((c) => c.title).join(", ")} changed after this request was made. Ask for changes so ${authorName} can redo ${conflicts.length === 1 ? "it" : "them"}.`}
              />
            ) : null}
          </>
        ) : null}
      </div>
      {blocked.length > 0 ? (
        <p className="mt-2 text-xs text-kumo-subtle">
          {authorName} can't publish {blocked.join(", ")} themselves, so this needs a publisher who can.
        </p>
      ) : null}
      {canApprove && cantApprove ? <p className="mt-2 text-xs text-kumo-danger">{cantApprove}</p> : null}
      {asking ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input
            size="sm"
            className="min-w-48 flex-1"
            aria-label="What should change"
            placeholder="What should change?"
            autoFocus
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) sendBack();
            }}
          />
          <Button size="sm" variant="ghost" onClick={() => setAsking(false)}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" disabled={comment.trim() === "" || busy} loading={busy} onClick={sendBack}>
            Send back
          </Button>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="flex-1" />
          {mine ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void settle("withdraw")}>
              Withdraw
            </Button>
          ) : null}
          {canApprove ? (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAsking(true)}>
                Ask for changes
              </Button>
              {changes ? (
                <WaitButton
                  size="sm"
                  variant="primary"
                  disabled={conflicts.length > 0 || preview.error !== null || cantApprove !== null}
                  waiting={busy || preview.waiting}
                  onClick={() => preview.current && void settle("approve", { confirm: preview.current.confirm })}
                >
                  {moved ? "Approve the new preview" : "Approve & publish"}
                </WaitButton>
              ) : null}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
