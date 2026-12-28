import { Badge, Banner, Button, Input, Loader, Tabs } from "@cloudflare/kumo";
import { CaretDownIcon, CaretRightIcon, InfoIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type ActivityType,
  type ApprovalRequest,
  type Change,
  type RequestStatus,
  SERVICE_ACCOUNT_PREFIX,
  canPublish,
  deletionImpact,
  findConflicts,
  previewDigest,
} from "../../../src/index.js";
import { REQUEST_CLOSED } from "../../../src/requests.js";
import type { ConstellationState } from "../../../src/server/index.js";
import { requestLabel, uncoveredLayers } from "../impact";
import { RemovalImpact } from "../RemovalImpact";
import { describeChange, formatTime } from "../describe";
import { Expander, SourceSummary } from "../SourceSummary";
import { credentialNote } from "../sources";
import { personName, useStore } from "../state";
import { summarizeSources } from "../summary";
import { messageOf } from "../sync";
import { Avatar, Card, Diff, ScopeBadge, SectionHeader, plural } from "../ui";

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

/** Starts closed: its changes load the first time it's opened. `onClosed` runs when someone else had settled it by then. */
function RequestCard({ request, onClosed }: { request: ConstellationState["requests"][number]; onClosed: () => void }) {
  const { server, draft, act, read, setError, label } = useStore();
  const [open, setOpen] = useState(false);
  // A pending request's changes never change, so once loaded they stay right.
  const [loaded, setLoaded] = useState<Change[] | null>(null);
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
  // What approving removes, as the server will see it: this request never blocks or is closed by itself.
  const impact = useMemo(() => changes && deletionImpact(server, changes, request.id), [server, changes, request.id]);
  const uncovered = impact ? uncoveredLayers(server, me.grants, impact.requires) : [];
  const cantApprove =
    impact && impact.blocks.length > 0
      ? `Approving it would remove part of ${impact.blocks.map((r) => requestLabel(server, r)).join(", ")}. Withdraw or send back ${impact.blocks.length === 1 ? "that request" : "those requests"} first.`
      : uncovered.length > 0
        ? `You can't publish ${uncovered.join(", ")}, which approving this removes.`
        : null;
  const blocked = [...new Set(request.scopes.filter((s) => !canPublish(author?.grants ?? [], s, retired)).map(label))];
  const conflicts = changes ? findConflicts(server.workspace, changes) : [];
  // Recomputed against what's published now: inherited entries may have moved since the request was made.
  const summary = useMemo(() => changes && summarizeSources(server.workspace, changes, server.releases), [server, changes]);
  // Kept between renders: a request can hold thousands of changes, and typing a comment shouldn't redraw them all.
  const changeList = useMemo(
    () =>
      changes && (
        <ul className="mt-2 flex flex-col gap-1.5">
          {changes.map((c) => {
            const { title, kind, diff } = describeChange(c, draft);
            return (
              <li key={c.id} className="text-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  {title}
                  <Badge variant="neutral">{kind}</Badge>
                  <ScopeBadge scope={c.scope} />
                </div>
                <Diff lines={diff} />
              </li>
            );
          })}
        </ul>
      ),
    [changes, draft],
  );
  const pinOf = (project: string, source: string) =>
    server.sourceDelivery.find((d) => d.project === project && d.source === source)?.pin ?? null;
  const pinned = summary?.rows.filter((row) => row.release && pinOf(row.project, row.source) !== null) ?? [];
  const [preview, setPreview] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  useEffect(() => {
    if (!changes) return;
    let current = true;
    previewDigest(server.workspace, changes, impact).then(
      (digest) => {
        if (!current) return;
        setPreview(digest);
        setPreviewError(null);
      },
      (error: unknown) => current && setPreviewError(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      current = false;
    };
  }, [server.workspace, changes, impact]);
  const moved = preview !== null && preview !== request.preview;
  const settle = async (action: string, body: object = {}) => {
    setBusy(true);
    await act(`/api/requests/${request.id}/${action}`, body, (message) => (message === REQUEST_CLOSED ? onClosed() : setError(message)));
    setBusy(false);
  };
  const load = () => {
    setLoadError(null);
    read<ApprovalRequest>(`/api/requests/${request.id}`).then(
      (full) => setLoaded(full.changes),
      (e: unknown) => (messageOf(e) === REQUEST_CLOSED ? onClosed() : setLoadError(messageOf(e))),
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
        {changes && summary ? (
          <>
            {moved ? (
              <Banner
                className="mt-2"
                size="sm"
                variant="alert"
                icon={<WarningCircleIcon />}
                title="This now publishes something else"
                description={
                  impact
                    ? `What this removes changed since ${mine ? "you" : authorName} asked. The edits are the same; check what approving it now removes below.`
                    : `Inherited entries or inflection rules changed since ${mine ? "you" : authorName} asked. The edits are the same; check what they now do below before approving.`
                }
              />
            ) : null}
            <div className="mt-2 rounded-lg bg-kumo-base p-2 ring ring-kumo-hairline">
              {/* Remounted for every recomputed preview, so a moved diff shows open and confirming means having seen it. */}
              <SourceSummary key={preview ?? "checking"} summary={summary} open={moved} />
              {impact ? (
                <div className="mt-2 border-t border-kumo-hairline pt-2">
                  <RemovalImpact changes={changes} impact={impact} />
                </div>
              ) : null}
            </div>
            {previewError ? (
              <p className="mt-2 text-xs text-kumo-danger">
                Couldn't check this request's preview: {previewError}
                {globalThis.isSecureContext ? "" : " Open Constellation over https or on localhost to approve it."}
              </p>
            ) : null}
            {pinned.length > 0 ? (
              <Expander
                label={`${plural(pinned.length, "pinned source")} won't get the new release on ${pinned.length === 1 ? "its" : "their"} own`}
              >
                {pinned.map((row) => (
                  <p key={`${row.project}/${row.source}`} className="flex items-start gap-2 py-1 text-sm">
                    <WarningCircleIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />
                    {row.name} is pinned to {pinOf(row.project, row.source)}, so it won't get release {row.release?.number} on its own.
                  </p>
                ))}
              </Expander>
            ) : null}
            {changeList}
            {conflicts.length > 0 ? (
              <Banner
                className="mt-2"
                size="sm"
                variant="alert"
                icon={<WarningCircleIcon />}
                title="Someone published over part of this"
                description={`${conflicts.map((c) => describeChange(c, draft).title).join(", ")} changed after this request was made. Ask for changes so ${authorName} can redo ${conflicts.length === 1 ? "it" : "them"}.`}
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
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || conflicts.length > 0 || preview === null || cantApprove !== null}
                  loading={busy}
                  onClick={() => void settle("approve", moved ? { confirm: preview } : {})}
                >
                  {moved ? "Approve the new preview" : "Approve & publish"}
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
