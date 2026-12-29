import { Banner, Button, Checkbox, Dialog, Input } from "@cloudflare/kumo";
import { CheckCircleIcon, InfoIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { releaseLabel, sourceLabel } from "../../src/index.js";
import type { DraftList } from "../../src/server/drafts.js";
import type { ConstellationOverview } from "../../src/server/handler.js";
import type { DraftsPreview } from "../../src/server/preview.js";
import { DraftLines, LoadError, Loading } from "./DraftLines";
import { NOTHING, actionText, noteFor, pinWarnings, publishShown } from "./preview";
import { RemovalImpact } from "./RemovalImpact";
import { Expander, PreviewArea, SourceSummary, WORKING_IT_OUT } from "./SourceSummary";
import { useStore } from "./state";
import { summaryOf } from "./summary";
import { type Seen, countsText, draftsOf, followDrafts, lineOrder, openGlossary, startTicks, without } from "./ticks";
import { DialogError, WaitButton, plural } from "./ui";
import { useDraftList } from "./useDraftList";
import { usePreview } from "./usePreview";

export function PublishDialog() {
  const { publishOpen, setPublishOpen } = useStore();
  const close = () => setPublishOpen(false);
  return (
    <Dialog.Root open={publishOpen} onOpenChange={(open) => !open && close()}>
      <Dialog size="xl" className="max-h-[90vh] overflow-y-auto p-0">
        {publishOpen ? <PublishBody onClose={close} /> : null}
      </Dialog>
    </Dialog.Root>
  );
}

interface Done {
  title: string;
  /** How many changes are left in the draft, or null when that couldn't be loaded. */
  left: number | null;
}

const countOf = (list: DraftList) => list.layers.reduce((n, l) => n + l.drafts.length, 0);

function PublishBody({ onClose }: { onClose: () => void }) {
  const { list, error, load } = useDraftList();
  const [done, setDone] = useState<Done | null>(null);
  if (done) return <Finished {...done} onClose={onClose} />;
  const glossaries = list?.layers.length ?? 0;
  return (
    <>
      <div className="flex items-start gap-3 p-5 pb-3">
        <div className="flex-1">
          <Dialog.Title className="text-lg font-semibold">Review &amp; publish</Dialog.Title>
          <Dialog.Description className="text-sm text-kumo-subtle">
            {list
              ? `${plural(countOf(list), "change")} in ${glossaries} ${glossaries === 1 ? "glossary" : "glossaries"}. `
              : "Everything that isn't published yet. "}
            Unticked changes stay in the draft.
          </Dialog.Description>
        </div>
        <Dialog.Close render={<Button variant="ghost" shape="square" size="sm" icon={<XIcon />} aria-label="Close" />} />
      </div>
      {list ? (
        <Review list={list} listError={error} load={load} onDone={setDone} onClose={onClose} />
      ) : (
        <div className="border-t border-kumo-hairline px-5 py-3">
          {error ? (
            <LoadError title="Couldn't load the changes" error={error} retry={() => void load()} />
          ) : (
            <Loading what="Loading the changes…" />
          )}
        </div>
      )}
    </>
  );
}

function Finished({ title, left, onClose }: Done & { onClose: () => void }) {
  const { setTab } = useStore();
  return (
    <div className="p-8 text-center">
      <CheckCircleIcon size={40} weight="fill" className="mx-auto text-kumo-success" />
      <Dialog.Title className="mt-3 text-lg font-semibold">{title}</Dialog.Title>
      <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
        {left === null ? "" : left > 0 ? `${plural(left, "change")} still in the draft. ` : "The draft is empty. "}See Activity for details.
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

const NOTE_LIMIT = 2000;
/** These stay above the buttons, where a narrow window needs the room for the list. */
const READ_OUT_WHEN_NARROW = "max-sm:sr-only";

/** What tells the server which drafts someone saw. */
const seen = (drafts: Seen[]) => drafts.map(({ ref, version }) => ({ ref, version }));

interface ReviewProps {
  list: DraftList;
  listError: string | null;
  load: () => Promise<DraftList | null>;
  onDone: (done: Done) => void;
  onClose: () => void;
}

function Review({ list, listError, load, onDone, onClose }: ReviewProps) {
  const { server, draft, label, tab, view, act, ask, reload, setError } = useStore();
  const published = server.workspace;
  const [open] = useState(() => openGlossary(tab, view));
  const [opened] = useState(() => list.layers.flatMap(draftsOf));
  const [ticks, setTicks] = useState(() => startTicks(list.layers, open));
  const [moveSources, setMoveSources] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  /** What was published before the request for the rest was refused. */
  const [partDone, setPartDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const drafts = useMemo(() => list.layers.flatMap(draftsOf), [list]);
  const lines = useMemo(() => lineOrder(list.layers, open, draft.projects), [list, open, draft.projects]);
  const { ticked, lost, changed, added, gone } = useMemo(() => followDrafts(drafts, opened, ticks), [drafts, opened, ticks]);
  // Kept between renders: typing a note shouldn't write out thousands of ticks again.
  const body = useMemo(
    () => (ticked.size === 0 ? null : JSON.stringify({ drafts: seen(drafts.filter((d) => ticked.has(d.ref))) })),
    [drafts, ticked],
  );
  // When the list is behind, so are the names, pins and rights, which come from the state.
  const catchUp = useCallback(async () => {
    const now = await load();
    void reload();
    return now;
  }, [load, reload]);
  // While it publishes, the window keeps showing what the person confirmed.
  const preview = usePreview<DraftsPreview>(busy ? null : body, { list: { now: list, load: catchUp } });
  const answer = (body === null && !busy ? null : preview.last) ?? NOTHING;
  const { publish, request, ...shown } = answer;
  const discarded = useMemo(() => new Map(shown.discarded.flatMap(({ why, refs }) => refs.map((ref) => [ref, why]))), [shown.discarded]);
  const needsApproval = useMemo(() => new Set(request?.drafts.map((d) => d.ref)), [request]);
  const marks = useMemo(() => ({ ticked, changed, added, needsApproval, discarded }), [ticked, changed, added, needsApproval, discarded]);
  const chosen = drafts.filter((d) => ticked.has(d.ref) && !discarded.has(d.ref)).length;
  const conflicts = useMemo(() => new Set(shown.conflicts), [shown.conflicts]);
  const conflicting = drafts.filter((d) => conflicts.has(d.ref));
  const summary = useMemo(() => summaryOf(shown, published.projects), [shown.sources, shown.lines, shown.unchanged, published.projects]);
  const releases = shown.sources.flatMap(({ project, source, release }) => (release ? [{ project, source, number: release.number }] : []));
  const pinned = useMemo(() => pinWarnings(shown.sources, server), [shown.sources, server]);
  const blocked = (publish?.removes?.blockedBy.length ?? 0) > 0;
  const action = chosen === 0 ? "Nothing ticked" : actionText(answer);
  const toCheck = lost.filter((d) => !discarded.has(d.ref));
  const releaseNote = note ?? noteFor(answer).slice(0, NOTE_LIMIT);
  const keyOf = (p: { project: string; source: string }) => `${p.project}/${p.source}`;
  const nameOf = (p: { project: string; source: string }) => {
    const project = draft.projects[p.project] ?? published.projects[p.project];
    return project ? sourceLabel(project, p.source) : keyOf(p);
  };

  const onBehind = useCallback(() => void catchUp(), [catchUp]);
  const discard = async (d: Seen) => {
    setBusy(true);
    setError(null);
    if (await act("/api/drafts/discard", { drafts: seen([d]) })) {
      setTicks((prev) => without(prev, new Set([d.ref])));
    }
    await load();
    setBusy(false);
  };
  const onDiscard = useCallback((d: Seen) => void discard(d), [act, load]);

  const submit = async () => {
    const confirmed = preview.current;
    if (!confirmed || body === null) return;
    /** After a refusal the list may be behind. */
    const stop = () => {
      void load();
      setBusy(false);
    };
    setBusy(true);
    setError(null);
    const outcomes = partDone === null ? [] : [partDone];
    let left: DraftList | null = null;
    if (confirmed.publish) {
      const movePins = releases.filter((r) => moveSources.includes(keyOf(r))).map(({ project, source }) => ({ project, source }));
      const send = async ({ publish: part }: DraftsPreview) => {
        let refused: unknown = null;
        const told = { drafts: part?.drafts, fingerprint: part?.fingerprint, note: releaseNote, movePins };
        await act("/api/publish", told, (_message, error) => (refused = error));
        return refused;
      };
      const lookAgain = async () => {
        // Not `reload`, which also fails when only the glossary behind the window can't be loaded. Without the pins as they are
        // now, nobody can tell whether the window still shows everything.
        const now = await ask<ConstellationOverview>("/api/overview").catch(() => null);
        const again = now && (await ask<DraftsPreview>("/api/preview", JSON.parse(body) as object).catch(() => null));
        return again && { answer: again, pins: pinWarnings(again.sources, now) };
      };
      const refused = await publishShown({ answer: confirmed, pins: pinned }, send, lookAgain);
      if (refused !== null) {
        setError(refused);
        return stop();
      }
      const names = releases.map((r) => releaseLabel(draft, r)).join(" and ");
      outcomes.push(names ? `Published ${names}` : "Published");
      left = await load();
      // What a removal discarded went with it. The rest is still a draft, and still ticked.
      const still = new Set(left?.layers.flatMap((l) => l.drafts.map(([ref]) => ref)));
      const went = [...confirmed.publish.drafts.map((d) => d.ref), ...[...discarded.keys()].filter((ref) => !still.has(ref))];
      setTicks((prev) => without(prev, new Set(went)));
      setPartDone(outcomes.join(". "));
    }
    if (confirmed.request) {
      if (!(await act("/api/requests", { drafts: confirmed.request.drafts, note: releaseNote }))) return stop();
      left = await load();
      outcomes.push("Request sent to a publisher");
    }
    setBusy(false);
    onDone({ title: outcomes.join(". "), left: left && countOf(left) });
  };

  return (
    <>
      <PreviewArea preview={preview} result={action}>
        <Section title={request && !publish ? "What this publishes once approved" : "What this publishes"}>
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
        {conflicting.length > 0 ? (
          <Banner
            className="mb-2"
            size="sm"
            variant="alert"
            icon={<WarningCircleIcon />}
            title="Someone published over some of these"
            description={`${countsText(
              conflicting.map((d) => d.scope),
              label,
            )} changed since ${conflicting.length === 1 ? "it was" : "they were"} drafted. Publishing fails until you discard and redo ${conflicting.length === 1 ? "it" : "them"}.`}
          />
        ) : null}
        {listError ? <LoadError title="Couldn't load the changes again" error={listError} retry={onBehind} /> : null}
        <DraftLines lines={lines} open={open} marks={marks} busy={busy} setTicks={setTicks} onDiscard={onDiscard} onBehind={onBehind} />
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
            title={`Changed since you opened this: ${countsText(
              toCheck.map((d) => d.scope),
              label,
            )}`}
            description={
              <span className={READ_OUT_WHEN_NARROW}>
                {toCheck.length === 1
                  ? "It's unticked. Check what it says now, and tick it to include it."
                  : "They're unticked. Check what they say now, and tick them to include them."}
              </span>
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
            title={`No longer in the draft: ${countsText(
              gone.map((d) => d.scope),
              label,
            )}`}
            description={
              <span className={READ_OUT_WHEN_NARROW}>
                Someone else published, discarded or sent {gone.length === 1 ? "it" : "them"} for approval. Activity says what was published
                or sent.
              </span>
            }
          />
        ) : null}
        <DialogError />
        <div className="flex flex-wrap items-center gap-2 pt-3">
          <span className="text-sm text-kumo-subtle">
            {chosen.toLocaleString("en")} of {drafts.length.toLocaleString("en")} changes ticked
          </span>
          <span className="ml-auto flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <WaitButton
              variant="primary"
              disabled={chosen === 0 || blocked || preview.error !== null}
              waiting={busy || preview.waiting}
              onClick={() => void submit()}
            >
              {preview.waiting ? WORKING_IT_OUT : action}
            </WaitButton>
          </span>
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
