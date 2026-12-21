import { Badge, Banner, Button, Checkbox, Dialog, Input, Table } from "@cloudflare/kumo";
import { CheckCircleIcon, InfoIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { type ReactNode, useMemo, useState } from "react";
import {
  ALL_LOCALES,
  applyChanges,
  canPublish,
  findConflicts,
  latestRelease,
  localeVersion,
  planReleases,
  releaseLabel,
  sourceLabel,
  sourceLocales,
} from "../../src/index.js";
import { describeChange } from "./describe";
import { personName, useStore } from "./state";
import { Diff, ScopeBadge, plural } from "./ui";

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

const NOTE_LIMIT = 2000;

function PublishBody({ onClose }: { onClose: () => void }) {
  const { server, draft, act, setTab, label, error, setError } = useStore();
  const me = server.me;
  const published = server.workspace;
  const [selected, setSelected] = useState(() => new Set(server.drafts.map((c) => c.ref)));
  const [openDiff, setOpenDiff] = useState<string | null>(null);
  const [moveSources, setMoveSources] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const summaries = useMemo(() => new Map(server.drafts.map((c) => [c.ref, describeChange(c, draft)])), [server.drafts, draft]);
  const chosen = useMemo(() => server.drafts.filter((c) => selected.has(c.ref)), [server.drafts, selected]);
  const { direct, needsApproval, plans, conflicts } = useMemo(() => {
    const mine = chosen.filter((c) => canPublish(me.grants, c.scope));
    // What publishing now releases; when everything needs approval, what the approval would release.
    const previewed = mine.length > 0 ? mine : chosen;
    return {
      direct: mine,
      needsApproval: chosen.filter((c) => !canPublish(me.grants, c.scope)),
      plans: planReleases(published, applyChanges(published, previewed), previewed),
      conflicts: findConflicts(published, chosen),
    };
  }, [chosen, me.grants, published]);
  const titles = chosen.map((c) => summaries.get(c.ref)?.title ?? c.ref);
  const defaultNote = titles.length > 5 ? `${titles.slice(0, 5).join(", ")} and ${titles.length - 5} more` : titles.join(", ");
  const releaseNote = note ?? defaultNote.slice(0, NOTE_LIMIT);
  const authors = [...new Set(server.drafts.map((c) => personName(server, c.by)))].join(" and ");
  const pinOf = (project: string, source: string) =>
    server.sourceDelivery.find((d) => d.project === project && d.source === source)?.pin ?? null;
  const canMove = (project: string) => canPublish(me.grants, { project, locale: ALL_LOCALES });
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

  const submit = async () => {
    setBusy(true);
    setError(null);
    const outcomes: string[] = [];
    if (direct.length > 0) {
      const names = plans
        .map((p) => releaseLabel(draft, { ...p, number: latestRelease(server.releases, p.project, p.source) + 1 }))
        .join(" and ");
      const movePins = plans.filter((p) => moveSources.includes(keyOf(p))).map(({ project, source }) => ({ project, source }));
      if (!(await act("/api/publish", { refs: direct.map((c) => c.ref), note: releaseNote, movePins }))) return setBusy(false);
      outcomes.push(names ? `Published ${names}` : "Published");
    }
    if (needsApproval.length > 0) {
      if (!(await act("/api/requests", { refs: needsApproval.map((c) => c.ref), note: releaseNote }))) return setBusy(false);
      outcomes.push("Request sent to a publisher");
    }
    setBusy(false);
    setDone(outcomes.join(". "));
  };

  const discard = (ref: string) => {
    setSelected((prev) => new Set([...prev].filter((r) => r !== ref)));
    void act("/api/drafts/discard", { refs: [ref] });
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
          return (
            <div key={c.ref} className="flex items-start gap-3 border-t border-kumo-hairline py-2 first:border-t-0">
              <Checkbox
                aria-label={`Include ${summary?.title ?? c.ref}`}
                checked={selected.has(c.ref)}
                onCheckedChange={(on) =>
                  setSelected((prev) => {
                    const next = new Set(prev);
                    if (on) next.add(c.ref);
                    else next.delete(c.ref);
                    return next;
                  })
                }
              />
              <div className={`min-w-0 flex-1 ${selected.has(c.ref) ? "" : "opacity-50"}`}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{summary?.title}</span>
                  <Badge variant="neutral">{summary?.kind}</Badge>
                  <ScopeBadge scope={c.scope} />
                  {!canPublish(me.grants, c.scope) ? <Badge variant="purple">Needs a publisher</Badge> : null}
                  {conflicts.includes(c) ? <Badge variant="warning">Published over</Badge> : null}
                  <span className="flex-1" />
                  <span className="text-xs text-kumo-subtle">{personName(server, c.by)}</span>
                  <Button size="xs" variant="ghost" onClick={() => setOpenDiff(openDiff === c.ref ? null : c.ref)}>
                    {openDiff === c.ref ? "Hide diff" : "Diff"}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => discard(c.ref)}>
                    Discard
                  </Button>
                </div>
                {openDiff === c.ref && summary ? <Diff lines={summary.diff} /> : null}
              </div>
            </div>
          );
        })}
      </Section>

      <Section title={direct.length > 0 ? "What this publishes" : "What this publishes once approved"}>
        <div className="overflow-x-auto">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Source</Table.Head>
                <Table.Head>New release</Table.Head>
                <Table.Head>Locales that change</Table.Head>
                <Table.Head>On its next build</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {Object.values(draft.projects).flatMap((project) =>
                project.sources.map((source) => {
                  const plan = plans.find((p) => p.project === project.id && p.source === source.id);
                  const key = `${project.id}/${source.id}`;
                  if (!plan)
                    return (
                      <Table.Row key={key}>
                        <Table.Cell>{sourceLabel(project, source.id)}</Table.Cell>
                        <Table.Cell className="text-kumo-subtle">No new release</Table.Cell>
                        <Table.Cell className="text-kumo-subtle">—</Table.Cell>
                        <Table.Cell className="text-kumo-subtle">Nothing changes</Table.Cell>
                      </Table.Row>
                    );
                  const latest = latestRelease(server.releases, project.id, source.id);
                  const locales = sourceLocales(project, source.id);
                  const all = plan.locales.length > 1 && plan.locales.length === locales.length;
                  const pin = pinOf(project.id, source.id);
                  return (
                    <Table.Row key={key}>
                      <Table.Cell>{sourceLabel(project, source.id)}</Table.Cell>
                      <Table.Cell className="tabular-nums">
                        {latest} → <b className="font-semibold">{latest + 1}</b>
                      </Table.Cell>
                      <Table.Cell className="tabular-nums">
                        {all
                          ? `All ${locales.length} · each +1`
                          : plan.locales.length === 0
                            ? "None (README only)"
                            : plan.locales.map((l) => {
                                const v = localeVersion(server.releases, project.id, source.id, l);
                                return (
                                  <span key={l} className="block whitespace-nowrap">
                                    {l} v{v} → <b className="font-semibold">v{v + 1}</b>
                                  </span>
                                );
                              })}
                      </Table.Cell>
                      <Table.Cell>
                        {pin !== null && !moveSources.includes(key) ? (
                          <span className="text-sm text-kumo-subtle">Pinned to {pin}: nothing until the pin moves</span>
                        ) : plan.locales.length === 0 ? (
                          <span className="text-sm text-kumo-subtle">Nothing re-translates</span>
                        ) : all ? (
                          <Badge variant="warning">Re-translates every page in {locales.length} locales</Badge>
                        ) : (
                          `Re-translates ${plan.locales.join(", ")} pages`
                        )}
                      </Table.Cell>
                    </Table.Row>
                  );
                }),
              )}
            </Table.Body>
          </Table>
        </div>
        <p className="mt-2 flex gap-2 rounded-lg bg-kumo-info-tint px-3 py-2 text-xs text-kumo-info">
          <InfoIcon size={14} className="mt-px shrink-0" />
          Only content translated during project builds re-translates by itself. UI strings and content translated outside a build keep
          their current translations until someone re-runs them.
        </p>
      </Section>

      {pinned.length > 0 ? (
        <Section title="Pinned sources">
          {pinned.map((p) => {
            const next = latestRelease(server.releases, p.project, p.source) + 1;
            return (
              <div key={keyOf(p)} className="flex items-start gap-2 py-1 text-sm">
                <WarningCircleIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />
                <div>
                  {nameOf(p)} is pinned to {pinOf(p.project, p.source)}, so it won't get release {next} on its own.
                  {canMove(p.project) && direct.length > 0 ? (
                    <div className="mt-1">
                      <Checkbox
                        label={`Move ${nameOf(p)} to ${next} after publishing`}
                        checked={moveSources.includes(keyOf(p))}
                        onCheckedChange={(on) => setMoveSources((prev) => (on ? [...prev, keyOf(p)] : prev.filter((s) => s !== keyOf(p))))}
                      />
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </Section>
      ) : null}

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
            description={`You can't publish ${[...new Set(needsApproval.map((c) => label(c.scope)))].join(", ")}. ${
              direct.length > 0
                ? "Those changes go to a publisher for approval with the same note; the rest publish now."
                : "Sending asks a publisher to approve all ticked changes."
            }`}
          />
        </div>
      ) : null}
      {error ? (
        <div className="px-5 pb-3">
          <Banner size="sm" variant="error" icon={<WarningCircleIcon />} description={error} />
        </div>
      ) : null}

      <div className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-kumo-hairline bg-kumo-tint px-5 py-3">
        <span className="text-sm text-kumo-subtle">
          {chosen.length} of {server.drafts.length} changes ticked
        </span>
        <span className="flex-1" />
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={chosen.length === 0 || busy} loading={busy} onClick={() => void submit()}>
          {chosen.length === 0
            ? "Nothing ticked"
            : direct.length === 0
              ? "Request approval"
              : needsApproval.length > 0
                ? `Publish ${direct.length}, request ${needsApproval.length}`
                : plans.length > 0
                  ? `Publish ${plural(plans.length, "release")}`
                  : "Publish"}
        </Button>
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
