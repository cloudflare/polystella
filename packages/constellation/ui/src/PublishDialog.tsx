import { Badge, Banner, Button, Checkbox, Dialog, Input, Loader } from "@cloudflare/kumo";
import { CheckCircleIcon, InfoIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { type ReactNode, useMemo, useState } from "react";
import {
  applyChanges,
  canDeliver,
  findConflicts,
  latestRelease,
  planReleases,
  previewDigest,
  releaseLabel,
  sourceLabel,
} from "../../src/index.js";
import { describeChange } from "./describe";
import { type Draft, followDrafts, layersOf, publishPlan, uncoveredLayers } from "./impact";
import { RemovalImpact } from "./RemovalImpact";
import { Expander, SourceSummary } from "./SourceSummary";
import { personName, useStore } from "./state";
import { summarizeSources } from "./summary";
import { UNSAVED } from "./sync";
import { DialogError, Diff, ScopeBadge, plural } from "./ui";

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
  const { server, draft, act, setTab, setError } = useStore();
  const me = server.me;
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
  const retired = server.retiredSources;
  const { chosen, direct, needsApproval, discarded, impact, requestImpact } = useMemo(() => publishPlan(server, ticked), [server, ticked]);
  const { plans, summary, conflicts } = useMemo(() => {
    // What publishing now releases; when everything needs approval, what the approval would release.
    const previewed = direct.length > 0 ? direct : chosen;
    return {
      plans: planReleases(published, applyChanges(published, previewed), previewed),
      summary: summarizeSources(published, previewed, server.releases),
      conflicts: findConflicts(published, chosen),
    };
  }, [chosen, direct, published, server.releases]);
  const blocked = (impact?.blocks.length ?? 0) > 0;
  const titlesOf = (changes: Draft[]) => changes.map((c) => (summaries.get(c.ref) ?? describeChange(c, draft)).title);
  const defaultNote = listed(titlesOf(chosen));
  const toCheck = server.drafts.filter((c) => changed.has(c.ref) && !ticked.has(c.ref) && !discarded.has(c.ref));
  const releaseNote = note ?? defaultNote.slice(0, NOTE_LIMIT);
  const authors = [...new Set(server.drafts.map((c) => personName(server, c.by)))].join(" and ");
  const pinOf = (project: string, source: string) =>
    server.sourceDelivery.find((d) => d.project === project && d.source === source)?.pin ?? null;
  const canMove = (project: string, source: string) => canDeliver(me.grants, project, source, retired);
  const keyOf = (p: { project: string; source: string }) => `${p.project}/${p.source}`;
  const nameOf = (p: { project: string; source: string }) => {
    const project = draft.projects[p.project] ?? published.projects[p.project];
    return project ? sourceLabel(project, p.source) : keyOf(p);
  };
  const pinned = plans.filter((p) => pinOf(p.project, p.source) !== null);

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
    setBusy(true);
    setError(null);
    const outcomes = partDone === null ? [] : [partDone];
    if (direct.length > 0) {
      const names = plans
        .map((p) => releaseLabel(draft, { ...p, number: latestRelease(server.releases, p.project, p.source) + 1 }))
        .join(" and ");
      const movePins = plans.filter((p) => moveSources.includes(keyOf(p))).map(({ project, source }) => ({ project, source }));
      // Confirms the removal shown above; the server refuses it if that changed meanwhile.
      let confirm: string | undefined;
      try {
        confirm = impact ? await previewDigest(published, direct, impact) : undefined;
      } catch (e) {
        setError(`Couldn't check what this removes: ${e instanceof Error ? e.message : String(e)}`);
        return setBusy(false);
      }
      if (!(await act("/api/publish", { drafts: seen(direct), note: releaseNote, movePins, confirm }))) return setBusy(false);
      outcomes.push(names ? `Published ${names}` : "Published");
      untick([...direct, ...(impact?.drafts ?? [])]);
      setPartDone(outcomes.join(". "));
    }
    if (needsApproval.length > 0) {
      if (!(await act("/api/requests", { drafts: seen(needsApproval), note: releaseNote }))) return setBusy(false);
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

      <Section title={direct.length > 0 ? "What this publishes" : "What this publishes once approved"}>
        <SourceSummary summary={summary} />
        {pinned.length > 0 ? (
          <Expander
            label={`${plural(pinned.length, "pinned source")} won't get the new release on ${pinned.length === 1 ? "its" : "their"} own`}
          >
            {pinned.map((p) => {
              const next = latestRelease(server.releases, p.project, p.source) + 1;
              return (
                <div key={keyOf(p)} className="flex items-start gap-2 py-1 text-sm">
                  <WarningCircleIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />
                  <div>
                    {nameOf(p)} is pinned to {pinOf(p.project, p.source)}, so it won't get release {next} on its own.
                    {canMove(p.project, p.source) && direct.length > 0 ? (
                      <div className="mt-1">
                        <Checkbox
                          label={`Move ${nameOf(p)} to ${next} after publishing`}
                          checked={moveSources.includes(keyOf(p))}
                          onCheckedChange={(on) =>
                            setMoveSources((prev) => (on ? [...prev, keyOf(p)] : prev.filter((s) => s !== keyOf(p))))
                          }
                        />
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </Expander>
        ) : null}
        <p className="mt-2 flex gap-2 rounded-lg bg-kumo-info-tint px-3 py-2 text-xs text-kumo-info">
          <InfoIcon size={14} className="mt-px shrink-0" />
          Only content translated during project builds re-translates by itself. UI strings and content translated outside a build keep
          their current translations until someone re-runs them.
        </p>
      </Section>

      {impact ? (
        <Section title="What this removes">
          <RemovalImpact changes={direct} impact={impact} />
        </Section>
      ) : null}
      {requestImpact ? (
        <Section title="What this removes once approved">
          <RemovalImpact changes={needsApproval} impact={requestImpact} />
        </Section>
      ) : null}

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
                  {needsApproval.includes(c) ? <Badge variant="purple">Needs a publisher</Badge> : null}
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

      {needsApproval.length > 0 ? (
        <div className="px-5 pb-3">
          <Banner
            size="sm"
            icon={<InfoIcon />}
            title={direct.length > 0 ? "Some of these need a publisher" : "This needs a publisher"}
            description={`You can't publish ${uncoveredLayers(server, me.grants, layersOf(needsApproval, requestImpact)).join(", ")}. ${
              direct.length > 0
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
          <Button variant="primary" disabled={chosen.length === 0 || busy || blocked} loading={busy} onClick={() => void submit()}>
            {chosen.length === 0
              ? "Nothing ticked"
              : blocked
                ? "Blocked by a pending request"
                : direct.length === 0
                  ? "Request approval"
                  : needsApproval.length > 0
                    ? `Publish ${direct.length}, request ${needsApproval.length}`
                    : plans.length > 0
                      ? `Publish ${plural(plans.length, "release")}`
                      : "Publish"}
          </Button>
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
