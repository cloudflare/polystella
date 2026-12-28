import { Badge, Banner, Button, Checkbox, Dialog, Input, Loader } from "@cloudflare/kumo";
import { CheckCircleIcon, InfoIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { type ReactNode, useMemo, useState } from "react";
import { releaseLabel, sourceLabel } from "../../src/index.js";
import type { DraftsPreview } from "../../src/server/preview.js";
import { describeChange } from "./describe";
import { NOTHING, pinWarnings, publishShown } from "./preview";
import { RemovalImpact } from "./RemovalImpact";
import { Expander, PreviewArea, SourceSummary, WORKING_IT_OUT } from "./SourceSummary";
import { personName, useStore } from "./state";
import { summaryOf } from "./summary";
import { UNSAVED } from "./sync";
import { type Draft, followDrafts } from "./ticks";
import { DialogError, Diff, ScopeBadge, WaitButton, plural } from "./ui";
import { usePreview } from "./usePreview";

export function PublishDialog() {
  const { server, publishOpen, setPublishOpen } = useStore();
  // A draft has a version to publish only once its save is answered.
  const saving = server.drafts.some((d) => d.version === UNSAVED);
  const close = () => setPublishOpen(false);
  return (
    <Dialog.Root open={publishOpen} onOpenChange={(open) => !open && close()}>
      <Dialog size="xl" className="max-h-[90vh] overflow-y-auto p-0">
        {publishOpen && saving ? (
          <div className="grid place-items-center gap-3 p-8">
            <Dialog.Title className="text-lg font-semibold">Saving your last edit…</Dialog.Title>
            <Loader />
          </div>
        ) : publishOpen ? (
          <PublishBody onClose={close} />
        ) : null}
      </Dialog>
    </Dialog.Root>
  );
}

const NOTE_LIMIT = 2000;

const listed = (titles: string[]): string =>
  titles.length > 5 ? `${titles.slice(0, 5).join(", ")} and ${titles.length - 5} more` : titles.join(", ");

/** What tells the server which drafts someone saw. */
const seen = (drafts: Draft[]) => drafts.map(({ ref, version }) => ({ ref, version }));

function PublishBody({ onClose }: { onClose: () => void }) {
  const { server, draft, act, ask, reload, setTab, setError } = useStore();
  const published = server.workspace;
  const [opened] = useState(server.drafts);
  const [ticks, setTicks] = useState(() => new Map(server.drafts.map((c) => [c.ref, c])));
  const [openDiff, setOpenDiff] = useState<string | null>(null);
  const [moveSources, setMoveSources] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  /** What was published before the request for the rest was refused. */
  const [partDone, setPartDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const summaries = useMemo(() => new Map(server.drafts.map((c) => [c.ref, describeChange(c, draft)])), [server.drafts, draft]);
  const { ticked, changed, gone } = useMemo(() => followDrafts(server.drafts, opened, ticks), [server.drafts, opened, ticks]);
  const body = ticked.size === 0 ? null : JSON.stringify({ drafts: seen(server.drafts.filter((c) => ticked.has(c.ref))) });
  // While it publishes, the window keeps showing what the person confirmed.
  const preview = usePreview<DraftsPreview>(busy ? null : body);
  const { publish, request, ...shown } = (body === null && !busy ? null : preview.last) ?? NOTHING;
  const discarded = useMemo(() => new Map(shown.discarded.flatMap(({ why, refs }) => refs.map((ref) => [ref, why]))), [shown.discarded]);
  const needsApproval = new Set(request?.drafts.map((d) => d.ref));
  const chosen = server.drafts.filter((c) => ticked.has(c.ref) && !discarded.has(c.ref));
  const conflicts = server.drafts.filter((c) => shown.conflicts.includes(c.ref));
  const summary = useMemo(() => summaryOf(shown, published.projects), [shown.sources, shown.lines, shown.unchanged, published.projects]);
  const releases = shown.sources.flatMap(({ project, source, release }) => (release ? [{ project, source, number: release.number }] : []));
  const pinned = useMemo(() => pinWarnings(shown.sources, server), [shown.sources, server]);
  const blocked = (publish?.removes?.blockedBy.length ?? 0) > 0;
  const titlesOf = (changes: Draft[]) => changes.map((c) => (summaries.get(c.ref) ?? describeChange(c, draft)).title);
  const action =
    chosen.length === 0
      ? "Nothing ticked"
      : blocked
        ? "Blocked by a pending request"
        : request
          ? publish
            ? `Publish ${publish.drafts.length}, request ${request.drafts.length}`
            : "Request approval"
          : releases.length > 0
            ? `Publish ${plural(releases.length, "release")}`
            : "Publish";
  const defaultNote = listed(titlesOf(chosen));
  const toCheck = server.drafts.filter((c) => changed.has(c.ref) && !ticked.has(c.ref) && !discarded.has(c.ref));
  const releaseNote = note ?? defaultNote.slice(0, NOTE_LIMIT);
  const authors = [...new Set(server.drafts.map((c) => personName(server, c.by)))].join(" and ");
  const keyOf = (p: { project: string; source: string }) => `${p.project}/${p.source}`;
  const nameOf = (p: { project: string; source: string }) => {
    const project = draft.projects[p.project] ?? published.projects[p.project];
    return project ? sourceLabel(project, p.source) : keyOf(p);
  };

  if (done) {
    return (
      <div className="p-8 text-center">
        <CheckCircleIcon size={40} weight="fill" className="mx-auto text-kumo-success" />
        <Dialog.Title className="mt-3 text-lg font-semibold">{done}</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
          {server.drafts.length > 0 ? `${plural(server.drafts.length, "change")} still in the draft.` : "The draft is empty."} See Activity
          for details.
        </Dialog.Description>
        <div className="mt-5 flex justify-center gap-2">
          <Button
            onClick={() => {
              onClose();
              setTab("activity");
            }}
          >
            Open Activity
          </Button>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    );
  }

  const untick = (drafts: Pick<Draft, "ref">[]) => {
    const refs = new Set(drafts.map((d) => d.ref));
    setTicks((prev) => new Map([...prev].filter(([ref]) => !refs.has(ref))));
  };

  const submit = async () => {
    const answer = preview.current;
    if (!answer || body === null) return;
    setBusy(true);
    setError(null);
    const outcomes = partDone === null ? [] : [partDone];
    if (answer.publish) {
      const movePins = releases.filter((r) => moveSources.includes(keyOf(r))).map(({ project, source }) => ({ project, source }));
      const left = new Set<string>();
      const send = async ({ publish: part }: DraftsPreview) => {
        let refused: unknown = null;
        const told = { drafts: part?.drafts, fingerprint: part?.fingerprint, note: releaseNote, movePins };
        const after = await act("/api/publish", told, (_message, error) => (refused = error));
        for (const { ref } of after?.drafts ?? []) left.add(ref);
        return refused;
      };
      const lookAgain = async () => {
        const now = await reload();
        const again = now && (await ask<DraftsPreview>("/api/preview", JSON.parse(body) as object).catch(() => null));
        return again && { answer: again, pins: pinWarnings(again.sources, now) };
      };
      const refused = await publishShown({ answer, pins: pinned }, send, lookAgain);
      if (refused !== null) {
        setError(refused);
        return setBusy(false);
      }
      const names = releases.map((r) => releaseLabel(draft, r)).join(" and ");
      outcomes.push(names ? `Published ${names}` : "Published");
      // What a removal discarded went with it. The rest is still a draft, and still ticked.
      untick([...answer.publish.drafts, ...[...discarded.keys()].filter((ref) => !left.has(ref)).map((ref) => ({ ref }))]);
      setPartDone(outcomes.join(". "));
    }
    if (answer.request) {
      if (!(await act("/api/requests", { drafts: answer.request.drafts, note: releaseNote }))) return setBusy(false);
      outcomes.push("Request sent to a publisher");
    }
    setBusy(false);
    setDone(outcomes.join(". "));
  };

  const discard = async (c: Draft) => {
    setBusy(true);
    setError(null);
    if (await act("/api/drafts/discard", { drafts: seen([c]) })) untick([c]);
    setBusy(false);
  };

  return (
    <>
      <div className="flex items-start gap-3 p-5 pb-3">
        <div className="flex-1">
          <Dialog.Title className="text-lg font-semibold">Review &amp; publish</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">
            {plural(server.drafts.length, "change")} by {authors}. Unticked changes stay in the draft.
          </Dialog.Description>
        </div>
        <Dialog.Close render={<Button variant="ghost" shape="square" size="sm" icon={<XIcon />} aria-label="Close" />} />
      </div>

      <PreviewArea preview={preview} result={action}>
        <Section title={publish ? "What this publishes" : "What this publishes once approved"}>
          <SourceSummary summary={summary} />
          {pinned.length > 0 ? (
            <Expander
              label={`${plural(pinned.length, "pinned source")} won't get the new release on ${pinned.length === 1 ? "its" : "their"} own`}
            >
              {pinned.map((p) => (
                <div key={keyOf(p)} className="flex items-start gap-2 py-1 text-sm">
                  <WarningCircleIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />
                  <div>
                    {nameOf(p)} is pinned to {p.pin}, so it won't get release {p.next} on its own.
                    {p.movable && publish ? (
                      <div className="mt-1">
                        <Checkbox
                          label={`Move ${nameOf(p)} to ${p.next} after publishing`}
                          checked={moveSources.includes(keyOf(p))}
                          onCheckedChange={(on) =>
                            setMoveSources((prev) => (on ? [...prev, keyOf(p)] : prev.filter((s) => s !== keyOf(p))))
                          }
                        />
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </Expander>
          ) : null}
          <p className="mt-2 flex gap-2 rounded-lg bg-kumo-info-tint px-3 py-2 text-xs text-kumo-info">
            <InfoIcon size={14} className="mt-px shrink-0" />
            Only content translated during project builds re-translates by itself. UI strings and content translated outside a build keep
            their current translations until someone re-runs them.
          </p>
        </Section>

        {publish?.removes ? (
          <Section title="What this removes">
            <RemovalImpact removes={publish.removes} />
          </Section>
        ) : null}
        {request?.removes ? (
          <Section title="What this removes once approved">
            <RemovalImpact removes={request.removes} />
          </Section>
        ) : null}
      </PreviewArea>

      <Section title="Changes">
        {conflicts.length > 0 ? (
          <Banner
            className="mb-2"
            size="sm"
            variant="alert"
            icon={<WarningCircleIcon />}
            title="Someone published over some of these"
            description={`${conflicts.map((c) => summaries.get(c.ref)?.title).join(", ")} changed since ${conflicts.length === 1 ? "it was" : "they were"} drafted. Publishing fails until you discard and redo ${conflicts.length === 1 ? "it" : "them"}.`}
          />
        ) : null}
        {server.drafts.map((c) => {
          const summary = summaries.get(c.ref);
          const discardedBy = discarded.get(c.ref);
          const included = ticked.has(c.ref) && !discardedBy;
          const isChanged = changed.has(c.ref);
          return (
            <div key={c.ref} className="flex items-start gap-3 border-t border-kumo-hairline py-2 first:border-t-0">
              <Checkbox
                aria-label={`Include ${summary?.title ?? c.ref}`}
                checked={included}
                disabled={discardedBy !== undefined}
                onCheckedChange={(on) => (on ? setTicks((prev) => new Map(prev).set(c.ref, c)) : untick([c]))}
              />
              <div className={`min-w-0 flex-1 ${included || isChanged ? "" : "opacity-50"}`}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{summary?.title}</span>
                  <Badge variant="neutral">{summary?.kind}</Badge>
                  <ScopeBadge scope={c.scope} />
                  {needsApproval.has(c.ref) ? <Badge variant="purple">Needs a publisher</Badge> : null}
                  {isChanged ? <Badge variant="warning">Changed since you opened this</Badge> : null}
                  {discardedBy ? <Badge variant="warning">{discardedBy}</Badge> : null}
                  {conflicts.includes(c) ? <Badge variant="warning">Published over</Badge> : null}
                  <span className="flex-1" />
                  <span className="text-xs text-kumo-subtle">{personName(server, c.by)}</span>
                  {isChanged ? null : (
                    <Button size="xs" variant="ghost" onClick={() => setOpenDiff(openDiff === c.ref ? null : c.ref)}>
                      {openDiff === c.ref ? "Hide diff" : "Diff"}
                    </Button>
                  )}
                  <Button size="xs" variant="ghost" disabled={busy} onClick={() => void discard(c)}>
                    Discard
                  </Button>
                </div>
                {(isChanged || openDiff === c.ref) && summary ? <Diff lines={summary.diff} /> : null}
              </div>
            </div>
          );
        })}
      </Section>

      <Section title="Release note">
        <Input
          aria-label="Release note"
          className="w-full"
          maxLength={NOTE_LIMIT}
          value={releaseNote}
          onChange={(e) => setNote(e.target.value)}
        />
        <p className="mt-1.5 text-xs text-kumo-subtle">Shown in each source's release history and in the README revision history.</p>
      </Section>

      {request ? (
        <div className="px-5 pb-3">
          <Banner
            size="sm"
            icon={<InfoIcon />}
            title={publish ? "Some of these need a publisher" : "This needs a publisher"}
            description={`You can't publish ${request.needs.join(", ")}. ${
              publish
                ? "Those changes go to a publisher for approval with the same note; the rest publish now."
                : "Sending asks a publisher to approve all ticked changes."
            }`}
          />
        </div>
      ) : null}

      <div className="sticky bottom-0 border-t border-kumo-hairline bg-kumo-tint px-5 pb-3">
        {partDone !== null && !busy ? (
          <Banner
            className="mt-3"
            size="sm"
            icon={<CheckCircleIcon />}
            title={partDone}
            description="Only that part went through. The changes that need a publisher weren't sent."
          />
        ) : null}
        {toCheck.length > 0 ? (
          <Banner
            className="mt-3"
            size="sm"
            variant="alert"
            role="alert"
            icon={<WarningCircleIcon />}
            title={`Changed since you opened this: ${listed(titlesOf(toCheck))}`}
            description={
              toCheck.length === 1
                ? "It's unticked. Check what it says now, and tick it to include it."
                : "They're unticked. Check what they say now, and tick them to include them."
            }
          />
        ) : null}
        {gone.length > 0 && !busy ? (
          <Banner
            className="mt-3"
            size="sm"
            variant="alert"
            role="alert"
            icon={<WarningCircleIcon />}
            title={`No longer in the draft: ${listed(titlesOf(gone))}`}
            description={`Someone else published, discarded or sent ${gone.length === 1 ? "it" : "them"} for approval. Activity says what was published or sent.`}
          />
        ) : null}
        <DialogError />
        <div className="flex flex-wrap items-center gap-2 pt-3">
          <span className="text-sm text-kumo-subtle">
            {chosen.length} of {server.drafts.length} changes ticked
          </span>
          <span className="flex-1" />
          <Button onClick={onClose}>Cancel</Button>
          <WaitButton
            variant="primary"
            disabled={chosen.length === 0 || blocked || preview.error !== null}
            waiting={busy || preview.waiting}
            onClick={() => void submit()}
          >
            {preview.waiting ? WORKING_IT_OUT : action}
          </WaitButton>
        </div>
      </div>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="border-t border-kumo-hairline px-5 py-3">
      <p className="mb-2 text-xs font-semibold tracking-wide text-kumo-subtle uppercase">{title}</p>
      {children}
    </div>
  );
}
