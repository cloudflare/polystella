import { Badge, Banner, Button, Input, Tabs } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { type ActivityType, type ApprovalRequest, type RequestStatus, canPublish, findConflicts } from "../../../src/index.js";
import { describeChange, formatTime } from "../describe";
import { personName, useStore } from "../state";
import { Avatar, Card, Diff, ScopeBadge, SectionHeader, plural } from "../ui";

const TYPE_LABEL: Record<ActivityType, [string, "purple" | "green" | "blue" | "neutral"]> = {
  request: ["Approval", "purple"],
  publish: ["Publish", "green"],
  delivery: ["Delivery", "neutral"],
  people: ["People", "blue"],
};

const STATUS: Record<RequestStatus, [string, "info" | "success" | "warning" | "neutral"]> = {
  pending: ["Waiting for a publisher", "info"],
  approved: ["Approved", "success"],
  changes: ["Changes requested", "warning"],
  withdrawn: ["Withdrawn", "neutral"],
};

type Filter = "all" | ActivityType;

export function Activity() {
  const { server } = useStore();
  const [filter, setFilter] = useState<Filter>("all");
  const pending = server.requests.filter((r) => r.status === "pending");
  const count = (f: Filter) => server.events.filter((e) => f === "all" || e.type === f).length;

  return (
    <Card>
      <SectionHeader title="Activity" sub="Approvals, publishes, delivery changes and project fetches, newest first." />
      <div className="mt-3 flex flex-col gap-2">
        {pending.map((r) => (
          <RequestCard key={r.id} request={r} />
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
                  <div className="font-medium">{e.title}</div>
                  {e.detail ? <div className="text-sm text-kumo-subtle">{e.detail}</div> : null}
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

function RequestCard({ request }: { request: ApprovalRequest }) {
  const { server, draft, act, label } = useStore();
  const [showDiffs, setShowDiffs] = useState(false);
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const me = server.me;
  const author = server.people.find((p) => p.email === request.by);
  const authorName = personName(server, request.by);
  const mine = request.by === me.email;
  const canApprove = !mine && request.changes.every((c) => canPublish(me.grants, c.scope));
  const blocked = [...new Set(request.changes.filter((c) => !canPublish(author?.grants ?? [], c.scope)).map((c) => label(c.scope)))];
  const conflicts = findConflicts(server.workspace, request.changes);
  const settle = async (action: string, body: object = {}) => {
    setBusy(true);
    await act(`/api/requests/${request.id}/${action}`, body);
    setBusy(false);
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
            {mine ? "You asked" : `${authorName} asks`} to publish {plural(request.changes.length, "change")}
          </div>
          <div className="text-sm text-kumo-subtle">
            {formatTime(request.at)}
            {request.note ? ` · “${request.note}”` : ""}
          </div>
        </div>
        <Badge variant={canApprove ? "purple" : "warning"}>{canApprove ? "Needs your approval" : "Waiting for a publisher"}</Badge>
      </div>
      <ul className="mt-2 flex flex-col gap-1.5">
        {request.changes.map((c) => {
          const summary = describeChange(c, draft);
          return (
            <li key={c.id} className="text-sm">
              <div className="flex flex-wrap items-center gap-1.5">
                {summary.title}
                <Badge variant="neutral">{summary.kind}</Badge>
                <ScopeBadge scope={c.scope} />
              </div>
              {showDiffs ? <Diff lines={summary.diff} /> : null}
            </li>
          );
        })}
      </ul>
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
      {blocked.length > 0 ? (
        <p className="mt-2 text-xs text-kumo-subtle">
          {authorName} can't publish {blocked.join(", ")} themselves, so this needs a publisher who can.
        </p>
      ) : null}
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
          <Button size="sm" onClick={() => setShowDiffs((v) => !v)}>
            {showDiffs ? "Hide changes" : "Review changes"}
          </Button>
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
              <Button
                size="sm"
                variant="primary"
                disabled={busy || conflicts.length > 0}
                loading={busy}
                onClick={() => void settle("approve")}
              >
                Approve &amp; publish
              </Button>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
