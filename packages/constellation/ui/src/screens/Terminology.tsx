import { Badge, Banner, Button, Dialog, DropdownMenu, Input, Loader, Meter, Table, Tabs } from "@cloudflare/kumo";
import { MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UploadSimpleIcon, XIcon } from "@phosphor-icons/react";
import { type GlossaryEntryFlags, entryFlag } from "@cloudflare/polystella-core";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  ALL_SOURCES,
  DEFAULT_SOURCE,
  type EffectiveTerm,
  type Entity,
  type Scope,
  type Term,
  applyChanges,
  effectiveDnt,
  effectiveTerms,
  entityRef,
  findOwnTerm,
  ignoresCase,
  sameScope,
  termsOverlap,
  translationsOf,
} from "../../../src/index.js";
import {
  EmptyDetail,
  EntryDetail,
  EntryRowButton,
  ListDetail,
  RowBadges,
  ShowDetailsSwitch,
  usePending,
  useRowSelection,
  useShowDetails,
} from "../EntryParts";
import { differingFlags, languageName } from "../describe";
import { type EntryRow, offCount, rowKey, sameAsSource, termNeedsAttention, termRows, visibleRows } from "../glossary-view";
import { MatchingSection } from "../MatchingControls";
import { otherLanguageNote } from "../source-settings";
import type { Draft } from "../../../src/server/store.js";
import { Announcement, MaybeOutOfDate, focusHeading } from "../GlossaryArea";
import { glossaryOf } from "../layers";
import { localesIn, partOf } from "../sources";
import { clashingTerm, editedTerm } from "../terms";
import { newId, partStatus, useGlossary, useStore } from "../state";
import { partKey } from "../sync";
import { Card, DialogError, EntryStateButton, ExportMenu, SectionHeader, Stat, UnmatchedMarkers } from "../ui";

type Filter = "all" | "attention" | "dnt" | "same";

const termRef = (t: Term): string => entityRef({ kind: "term", value: t });

/** The preferred translations of one language. */
export function Terminology() {
  const { server, view, label: labelOf, save, remove, edit, act } = useStore();
  const { draft } = useGlossary();
  const label = labelOf(view);
  const rows = useMemo(
    () => termRows(effectiveTerms(draft.terms, view, draft.projects, draft.markers, { includeOff: true })),
    [draft, view],
  );
  const beatingDnt = useMemo(() => {
    const dnt = effectiveDnt(draft.dnt, draft.terms, view, draft.projects, draft.markers);
    return new Set(
      rows
        .filter(
          ({ entry: t, offBy }) => !offBy && dnt.some((d) => termsOverlap(d.entry.term, ignoresCase(d.entry), t.source, ignoresCase(t))),
        )
        .map((r) => r.entry.id),
    );
  }, [draft, view, rows]);
  const importFormats = server.formats.filter((f) => f.import);
  const pending = usePending();
  const [showDetails, setShowDetails] = useShowDetails();
  const { selected, select, close, list, rowRef } = useRowSelection(view);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [imported, setImported] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importFormat = useRef("");

  const beatsDnt = (t: Term) => beatingDnt.has(t.id);
  const same = sameAsSource;
  const own = (t: Term) => sameScope(t.scope, view);
  // Off rows only show with details on, or when someone has to act on them. They count only when flagged for review.
  const applying = rows.filter((r) => !r.offBy);
  const attention = (r: EntryRow<Term>) => termNeedsAttention(r, view, pending);
  const counts: Record<Filter, number> = {
    all: applying.length,
    attention: rows.filter(attention).length,
    dnt: applying.filter((r) => beatsDnt(r.entry)).length,
    same: applying.filter((r) => same(r.entry)).length,
  };
  const matchesFilter = (row: EntryRow<Term>) => {
    const { entry: t, offBy } = row;
    if (query && !`${t.source} ${translationsOf(t).join(" ")}`.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "attention") return attention(row);
    if (filter === "dnt") return beatsDnt(t);
    if (filter === "same") return !offBy && same(t);
    return true;
  };
  // The open row stays listed whatever the filter, so a failed save keeps its dialog and what was typed.
  const shown = visibleRows(rows, view, pending, { showDetails, selected }).filter((r) => rowKey(r) === selected || matchesFilter(r));
  const current = selected === null ? undefined : rows.find((r) => rowKey(r) === selected);
  const ownMatch = (source: string, ignoreCase: boolean) => findOwnTerm(draft.terms, view, source.trim(), ignoreCase);

  /** Updates this layer's entry for `source`, or adds one (an override when a lower layer has the term). */
  const termEntity = (
    existing: Term | undefined,
    source: string,
    translations: [string, ...string[]],
    flags: GlossaryEntryFlags,
  ): Entity => ({
    kind: "term",
    value: editedTerm(existing, { id: newId(), scope: view, source }, translations, flags),
  });

  const moveToDnt = async (t: Term) => {
    const listed = draft.dnt.some((d) => sameScope(d.scope, view) && d.term === t.source);
    const moved = await edit([
      { ref: termRef(t), after: null },
      ...(listed
        ? []
        : [
            {
              after: {
                kind: "dnt",
                value: {
                  id: newId(),
                  scope: view,
                  term: t.source,
                  ignoreCase: t.ignoreCase,
                  inflections: t.inflections,
                  warnOnly: t.warnOnly,
                },
              },
            } as const,
          ]),
    ]);
    if (moved) close();
  };

  const importFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    setImported(null);
    const answer = await act<{ imported: number; conflicts: Entity[]; theirs: Draft[] }>("/api/import", {
      format: importFormat.current,
      scope: view,
      content: await file.text(),
    });
    if (!answer) return;
    // The file was written without knowing someone else's drafts, so these ask first, as any edit of an entry that changed.
    const before = new Map(answer.theirs.map((d) => [d.ref, d.before]));
    const asked = answer.conflicts.map((after) => ({ after, base: before.get(entityRef(after)) ?? null }));
    const kept = (await edit(asked)) ? 0 : asked.length;
    const count = answer.imported + asked.length - kept;
    setImported(
      `Imported ${count} ${count === 1 ? "entry" : "entries"} from ${file.name} as drafts.${kept > 0 ? ` ${kept} left out.` : ""}`,
    );
  };

  return (
    <ListDetail
      list={
        <Card>
          <SectionHeader
            title={`Preferred translations · ${label}`}
            sub="Sent only when the source term appears in the text, and they win over Do not translate."
            actions={
              <>
                <AddTermsDialog
                  label={label}
                  locale={view.locale}
                  exists={(source, ignoreCase) => ownMatch(source, ignoreCase) !== undefined}
                  onAdd={(terms, flags) =>
                    save(
                      ...terms.map((t) => termEntity(ownMatch(t.source, entryFlag(flags, "ignoreCase")), t.source, t.translations, flags)),
                    )
                  }
                />
                <input ref={fileInput} type="file" hidden onChange={(e) => void importFile(e.currentTarget)} />
                {importFormats.length > 0 ? (
                  <DropdownMenu>
                    <DropdownMenu.Trigger
                      render={
                        <Button size="sm" icon={<UploadSimpleIcon />}>
                          Import
                        </Button>
                      }
                    />
                    <DropdownMenu.Content>
                      <DropdownMenu.Group>
                        <DropdownMenu.Label>Into {label}, as drafts</DropdownMenu.Label>
                        {importFormats.map((f) => (
                          <DropdownMenu.Item
                            key={f.id}
                            onClick={() => {
                              importFormat.current = f.id;
                              fileInput.current?.click();
                            }}
                          >
                            {f.label}
                          </DropdownMenu.Item>
                        ))}
                      </DropdownMenu.Group>
                    </DropdownMenu.Content>
                  </DropdownMenu>
                ) : null}
                {/* Exports carry the default source's view, so another source's view offers none. */}
                {view.source === ALL_SOURCES || view.source === DEFAULT_SOURCE ? (
                  <ExportMenu project={view.project} locale={view.locale} />
                ) : null}
              </>
            }
          />
          <div className="mt-3 flex flex-wrap gap-6">
            <Stat value={counts.all} label="terms" />
            <Stat value={counts.attention} label="need attention" />
            <Stat value={applying.filter((r) => own(r.entry)).length} label={`in ${label}`} />
          </div>
          <OtherLanguageNote />
          {imported ? <p className="mt-2 text-sm text-kumo-success">{imported}</p> : null}
          <div className="mt-4">
            <Tabs
              variant="segmented"
              size="sm"
              value={filter}
              onValueChange={(v) => setFilter(v as Filter)}
              tabs={(
                [
                  ["all", "All"],
                  ["attention", "Needs attention"],
                  ["dnt", "Beats Do not translate"],
                  ["same", "Same as source"],
                ] as const
              ).map(([value, tabLabel]) => ({
                value,
                label: (
                  <span>
                    {tabLabel} <span className="text-kumo-subtle tabular-nums">{counts[value]}</span>
                  </span>
                ),
              }))}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <div className="relative min-w-48 flex-1">
              <MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-kumo-subtle" size={14} />
              <Input
                size="sm"
                className="w-full pl-8"
                aria-label="Search preferred translations"
                placeholder="Search source or translation"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <ShowDetailsSwitch on={showDetails} onChange={setShowDetails} off={offCount(rows)} />
          </div>
          <ul ref={list} tabIndex={-1} aria-label="Preferred translations" className="mt-3 flex flex-col outline-none">
            {shown.map((row) => {
              const t = row.entry;
              const key = rowKey(row);
              return (
                <EntryRowButton
                  key={key}
                  selected={selected === key}
                  dimmed={showDetails && row.offBy !== undefined}
                  rowRef={rowRef(key)}
                  onSelect={() => select(key)}
                >
                  <div className="grid grid-cols-2 items-baseline gap-x-3">
                    <span className="truncate font-medium" title={t.source}>
                      {t.source}
                    </span>
                    <span className="truncate" title={translationsOf(t).join(" · ")}>
                      {translationsOf(t).join(" · ")}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1 empty:hidden">
                    <RowBadges row={row} view={view} pending={pending} showDetails={showDetails}>
                      {row.offBy ? null : <QualityBadges term={t} beatsDnt={beatsDnt(t)} same={same(t)} />}
                    </RowBadges>
                  </div>
                </EntryRowButton>
              );
            })}
          </ul>
          {shown.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No preferred translations match.</p> : null}
          {filter === "all" ? <UnmatchedMarkers list="terms" rows={rows} /> : null}
          <p className="mt-2 text-xs text-kumo-subtle">
            Terms match in their exact capitalisation, and without other forms, unless you change that under Matching. Import adds drafts;
            Export reads what's published.
          </p>
        </Card>
      }
      detail={
        current ? (
          <EntryDetail key={selected} row={current} view={view} title={current.entry.source} pending={pending} onClose={close}>
            <TermBody
              row={current}
              beatsDnt={beatsDnt(current.entry)}
              same={same(current.entry)}
              onMoveToDnt={() => void moveToDnt(current.entry)}
              onDelete={async () => {
                if ((await remove(termRef(current.entry))) && current.replaces.length === 0) close();
              }}
              clash={(flags) => clashingTerm(draft.terms, view, current.entry, own(current.entry), entryFlag(flags, "ignoreCase"))}
              onSave={(translations, flags, opened) =>
                edit([
                  {
                    after: termEntity(
                      own(opened) ? opened : ownMatch(opened.source, entryFlag(flags, "ignoreCase")),
                      opened.source,
                      translations,
                      flags,
                    ),
                    // Opened as inherited, this layer had no entry: one that's here now is someone else's.
                    base: own(opened) ? { kind: "term", value: opened } : own(current.entry) ? null : undefined,
                  },
                ])
              }
            />
          </EntryDetail>
        ) : (
          <EmptyDetail />
        )
      }
    />
  );
}

function OtherLanguageNote() {
  const { draft, view } = useStore();
  const note = otherLanguageNote(draft.projects[view.project], view.source);
  return note ? <Banner className="mt-3" size="sm" description={note} /> : null;
}

function QualityBadges({ term, beatsDnt, same }: { term: Term; beatsDnt: boolean; same: boolean }) {
  return (
    <>
      {beatsDnt ? <Badge variant="info">Beats Do not translate</Badge> : null}
      {same ? <Badge variant="warning">Same as source</Badge> : null}
      {term.warning ? <Badge variant="warning">{term.warning}</Badge> : null}
    </>
  );
}

function TermBody({
  row,
  beatsDnt,
  same,
  onMoveToDnt,
  onDelete,
  clash,
  onSave,
}: {
  row: EntryRow<Term>;
  beatsDnt: boolean;
  same: boolean;
  onMoveToDnt: () => void;
  onDelete: () => Promise<void>;
  clash: (flags: GlossaryEntryFlags) => Term | undefined;
  onSave: (translations: [string, ...string[]], flags: GlossaryEntryFlags, opened: Term) => Promise<boolean>;
}) {
  const { view, label } = useStore();
  const t = row.entry;
  const isOwn = sameScope(t.scope, view);
  const flags = differingFlags(t);
  return (
    <>
      <p className="text-lg">{translationsOf(t).join(" · ")}</p>
      <p className="mt-1 text-sm text-kumo-subtle">
        {languageName(view.locale)} · {flags.length > 0 ? flags.map((f) => f.label).join(", ") : "Exact capitalisation, no other forms"}
      </p>
      <div className="mt-2 flex flex-wrap gap-1 empty:hidden">
        <QualityBadges term={t} beatsDnt={beatsDnt} same={same} />
      </div>
      {same && isOwn && row.replaces[0] ? (
        <p className="mt-2 text-xs text-kumo-subtle">
          Can't move to Do not translate: this overrides {label(row.replaces[0].scope)}, whose translation would come back and win.
        </p>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <EditTermDialog
          term={t}
          label={isOwn ? "Edit" : `Override for ${label(view)}`}
          locale={view.locale}
          clash={clash}
          onSave={onSave}
        />
        {same && isOwn ? (
          <Button size="sm" variant="secondary" disabled={row.replaces.length > 0} onClick={onMoveToDnt}>
            Move to Do not translate
          </Button>
        ) : null}
        {isOwn ? (
          <Button size="sm" variant="secondary-destructive" icon={<TrashIcon />} onClick={() => void onDelete()}>
            {row.replaces.length > 0 ? "Reset" : "Delete"}
          </Button>
        ) : (
          <EntryStateButton list="terms" row={row} />
        )}
      </div>
    </>
  );
}

interface NewTerm {
  key: string;
  source: string;
  translations: string[];
}

const blankTerm = (): NewTerm => ({ key: newId(), source: "", translations: [""] });

const clean = (translations: string[]): string[] => translations.map((t) => t.trim()).filter(Boolean);

/** One input per approved translation, with a button for another. */
function TranslationInputs({
  translations,
  label,
  onChange,
  onEnter,
}: {
  translations: string[];
  label: string;
  onChange: (translations: string[]) => void;
  onEnter?: (() => void) | undefined;
}) {
  const set = (i: number, value: string) => onChange(translations.map((t, j) => (j === i ? value : t)));
  return (
    <div className="flex flex-col gap-1">
      {translations.map((t, i) => (
        <div key={i} className="flex items-center gap-1">
          <Input
            size="sm"
            className="min-w-0 flex-1"
            aria-label={`${label} ${i + 1}`}
            placeholder={i === 0 ? "Translation" : "Another approved translation"}
            value={t}
            onChange={(e) => set(i, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) onEnter?.();
            }}
          />
          {translations.length > 1 ? (
            <Button
              size="xs"
              variant="ghost"
              shape="square"
              icon={<XIcon />}
              aria-label={`Remove ${label} ${i + 1}`}
              onClick={() => onChange(translations.filter((_, j) => j !== i))}
            />
          ) : null}
        </div>
      ))}
      <Button className="self-start" size="xs" variant="ghost" icon={<PlusIcon />} onClick={() => onChange([...translations, ""])}>
        Another translation
      </Button>
    </div>
  );
}

function EditTermDialog({
  term,
  label,
  locale,
  clash,
  onSave,
}: {
  term: Term;
  label: string;
  locale: string;
  clash: (flags: GlossaryEntryFlags) => Term | undefined;
  onSave: (translations: [string, ...string[]], flags: GlossaryEntryFlags, opened: Term) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(term);
  const [translations, setTranslations] = useState<string[]>([]);
  const [flags, setFlags] = useState<GlossaryEntryFlags>({});
  const [first, ...others] = clean(translations);
  const clashing = clash(flags);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setOpened(term);
          setTranslations(translationsOf(term));
          setFlags({ ignoreCase: term.ignoreCase, inflections: term.inflections, warnOnly: term.warnOnly });
        }
        // Closing mid-save would lose what a failed save needs to keep.
        if (o || !busy) setOpen(o);
      }}
    >
      <Dialog.Trigger
        render={
          <Button size="sm" variant="primary" icon={<PencilSimpleIcon />}>
            {label}
          </Button>
        }
      />
      <Dialog className="max-h-[90vh] overflow-y-auto p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold">{term.source}</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
          {languageName(locale)} translations. Any of them is fine; the first is the one the model is shown first.
        </Dialog.Description>
        <div className="mt-4">
          <TranslationInputs translations={translations} label={`Translation for ${term.source}`} onChange={setTranslations} />
        </div>
        <MatchingSection term={term.source} kind="term" flags={flags} onChange={setFlags} />
        {clashing ? (
          <p className="mt-3 text-xs text-kumo-warning">
            Already in this layer as “{clashing.source}”, which can match the same text. Edit that one instead, or keep exact
            capitalisation.
          </p>
        ) : null}
        <DialogError />
        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="primary"
            disabled={first === undefined || busy || clashing !== undefined}
            loading={busy}
            onClick={async () => {
              if (first === undefined) return;
              setBusy(true);
              const saved = await onSave([first, ...others], flags, opened);
              setBusy(false);
              if (saved) setOpen(false);
            }}
          >
            Save
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

function AddTermsDialog({
  label,
  locale,
  exists,
  onAdd,
}: {
  label: string;
  locale: string;
  exists: (source: string, ignoreCase: boolean) => boolean;
  onAdd: (terms: { source: string; translations: [string, ...string[]] }[], flags: GlossaryEntryFlags) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState([blankTerm()]);
  const [flags, setFlags] = useState<GlossaryEntryFlags>({});
  const ignoreCase = entryFlag(flags, "ignoreCase");
  const trimmed = rows.map((r) => ({ ...r, source: r.source.trim(), translations: clean(r.translations) }));
  const problem = (r: (typeof trimmed)[number], i: number): string | undefined => {
    if (!r.source && r.translations.length === 0) return undefined;
    if (!r.source || r.translations.length === 0) return r.source ? "Needs a translation." : "Needs the source term.";
    if (exists(r.source, ignoreCase)) return "Already in this layer. Open it in the list instead.";
    if (trimmed.findIndex((o) => termsOverlap(o.source, ignoreCase, r.source, ignoreCase)) !== i)
      return "Listed twice. Only the first one is added.";
    return undefined;
  };
  const ready = trimmed.flatMap((r, i) => {
    const [first, ...others] = r.translations;
    return r.source && first !== undefined && !problem(r, i)
      ? [{ source: r.source, translations: [first, ...others] as [string, ...string[]] }]
      : [];
  });
  const incomplete = trimmed.some((r) => Boolean(r.source) !== r.translations.length > 0);
  const setRow = (key: string, patch: Partial<NewTerm>) => setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const close = () => {
    setOpen(false);
    setRows([blankTerm()]);
    setFlags({});
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        // Closing mid-save would clear the rows a failed save needs to keep.
        if (o) setOpen(true);
        else if (!busy) close();
      }}
    >
      <Dialog.Trigger
        render={
          <Button size="sm" variant="primary" icon={<PlusIcon />}>
            Add terms
          </Button>
        }
      />
      <Dialog className="max-h-[90vh] overflow-y-auto p-6" size="xl">
        <Dialog.Title className="text-lg font-semibold">Add preferred translations</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
          Adds to {label}. Press Enter in the last row to add another.
        </Dialog.Description>
        <div className="mt-4 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1.5">
          <span className="text-xs font-medium text-kumo-subtle">Source</span>
          <span className="text-xs font-medium text-kumo-subtle">{languageName(locale)}</span>
          <span />
          {rows.map((r, i) => {
            const hint = problem(trimmed[i] ?? { ...r, translations: clean(r.translations) }, i);
            return (
              <Fragment key={r.key}>
                <Input
                  size="sm"
                  aria-label={`Source term ${i + 1}`}
                  placeholder="data center"
                  autoFocus={i === rows.length - 1}
                  value={r.source}
                  onChange={(e) => setRow(r.key, { source: e.target.value })}
                />
                <TranslationInputs
                  translations={r.translations}
                  label={`Translation ${i + 1}`}
                  onChange={(translations) => setRow(r.key, { translations })}
                  onEnter={i === rows.length - 1 ? () => setRows((prev) => [...prev, blankTerm()]) : undefined}
                />
                <Button
                  size="xs"
                  variant="ghost"
                  shape="square"
                  icon={<XIcon />}
                  aria-label={`Remove row ${i + 1}`}
                  disabled={rows.length === 1}
                  onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
                />
                {hint ? <p className="col-span-3 -mt-0.5 mb-1 text-xs text-kumo-warning">{hint}</p> : null}
              </Fragment>
            );
          })}
        </div>
        <Button className="mt-3" size="sm" variant="ghost" icon={<PlusIcon />} onClick={() => setRows((prev) => [...prev, blankTerm()])}>
          Add row
        </Button>
        <MatchingSection term={trimmed.find((r) => r.source)?.source ?? "data center"} kind="term" flags={flags} onChange={setFlags} />
        <DialogError />
        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="primary"
            disabled={ready.length === 0 || incomplete || busy}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              const added = await onAdd(ready, flags);
              setBusy(false);
              if (added) close();
            }}
          >
            {ready.length > 1 ? `Add ${ready.length} terms` : "Add term"}
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

/** Every language side by side. They load one after another, so its columns fill in from the left. */
type TermsBySource = ReadonlyMap<string, EffectiveTerm>;

/** What each language has, by source term, worked out again only for a language whose layers changed. */
function useTermsByLocale(view: Scope, locales: string[]): ReadonlyMap<string, TermsBySource> {
  const { kept, edits } = useStore().screen;
  const last = useRef<ReadonlyMap<string, { from: unknown[]; terms: TermsBySource }>>(new Map());
  const wanted = locales.join();
  return useMemo(() => {
    const now = new Map(
      wanted
        .split(",")
        .filter(Boolean)
        .map((locale) => {
          // The locale's own view, so overrides, offs and switched-off shared terms show as they do there.
          const own = { ...view, locale };
          const part = partOf(own);
          const from = [partKey(part), kept.overview, edits.length > 0 ? edits : null, ...part.map((key) => kept.layers.get(key))];
          const before = last.current.get(locale);
          if (before && from.every((f, i) => f === before.from[i])) return [locale, before] as const;
          const shown = glossaryOf(kept, part, edits);
          const { terms, projects, markers } = applyChanges(shown.workspace, shown.drafts);
          const rows = effectiveTerms(terms, own, projects, markers, { includeOff: true });
          return [locale, { from, terms: new Map(rows.map((e) => [e.term.source, e])) }] as const;
        }),
    );
    last.current = now;
    return new Map([...now].map(([locale, { terms }]) => [locale, terms]));
  }, [kept, edits, view, wanted]);
}

export function Coverage() {
  const { draft: everywhere, view, setView, label, screen, retry } = useStore();
  const area = useRef<HTMLDivElement>(null);
  const locales = localesIn(everywhere, view);
  const status = new Map(locales.map((locale) => [locale, partStatus(screen, { ...view, locale })]));
  const loaded = locales.filter((l) => status.get(l)?.ready);
  const failed = locales.filter((l) => status.get(l)?.problem);
  const stale = failed.filter((l) => loaded.includes(l));
  const lacking = failed.filter((l) => !loaded.includes(l));
  const done = loaded.length === locales.length;
  const waiting = loaded.length + lacking.length < locales.length;
  const byLocale = useTermsByLocale(view, loaded);
  const sources = useMemo(
    () => [...new Set([...byLocale.values()].flatMap((found) => [...found.keys()]))].sort((a, b) => a.localeCompare(b)),
    [byLocale],
  );
  const [missingOnly, setMissingOnly] = useState("all");
  const [query, setQuery] = useState("");
  const lookup = (source: string, locale: string) => byLocale.get(locale)?.get(source);
  const missing = sources.filter((source) => loaded.some((l) => !lookup(source, l)));
  const rows = (missingOnly === "missing" ? missing : sources).filter((source) => source.toLowerCase().includes(query.toLowerCase()));

  const [announced, setAnnounced] = useState("");
  const lackingKey = lacking.join(", ");
  const waited = useRef(false);
  useEffect(() => {
    if (waiting) waited.current = true;
    if (waiting || !waited.current) setAnnounced("");
    else setAnnounced(lackingKey ? `Couldn't load ${lackingKey}` : "All languages loaded");
  }, [waiting, lackingKey]);

  const tryAgain = () => {
    retry();
    focusHeading(area.current);
  };
  const tryAgainLink = (
    <button type="button" className="cursor-pointer text-sm underline" onClick={tryAgain}>
      Try again
    </button>
  );

  const table = (
    <Card>
      <SectionHeader
        title={`Preferred translations · ${label(view)}`}
        sub="Translations are per locale, so there's nothing to edit here. This shows every source term and where it's missing."
      />
      <OtherLanguageNote />
      <div className="mt-4 grid gap-4 sm:grid-cols-[auto_1fr]">
        <div className="flex gap-6">
          <Stat value={sources.length} label={done ? "source terms" : "source terms so far"} />
          {done ? (
            <Stat value={locales.length} label="locales" />
          ) : (
            <Stat
              value={
                <span className="flex items-center gap-1.5">
                  {waiting ? <Loader size={14} /> : null}
                  {loaded.length} of {locales.length}
                </span>
              }
              label="languages loaded"
            />
          )}
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {locales.map((l) => {
            if (!loaded.includes(l))
              return <Meter key={l} label={l} value={0} max={1} customValue={lacking.includes(l) ? "Couldn't load" : "Loading…"} />;
            const n = sources.filter((source) => lookup(source, l) && !lookup(source, l)?.offBy).length;
            return <Meter key={l} label={l} value={n} max={Math.max(1, sources.length)} customValue={`${n} / ${sources.length}`} />;
          })}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Tabs
          variant="segmented"
          size="sm"
          value={missingOnly}
          onValueChange={setMissingOnly}
          tabs={[
            { value: "all", label: `All ${sources.length}` },
            { value: "missing", label: done ? `Missing somewhere ${missing.length}` : "Missing somewhere" },
          ]}
        />
        <div className="relative min-w-48 flex-1">
          <MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-kumo-subtle" size={14} />
          <Input
            size="sm"
            className="w-full pl-8"
            aria-label="Search source terms"
            placeholder="Search source terms"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>
      <div className="mt-3 overflow-x-auto">
        <Table>
          <Table.Header>
            <Table.Row>
              <Table.Head>Source</Table.Head>
              {locales.map((l) => (
                <Table.Head key={l}>{l}</Table.Head>
              ))}
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.map((source, i) => (
              <Table.Row key={source}>
                <Table.Cell className="font-medium">{source}</Table.Cell>
                {locales.map((l) => {
                  if (lacking.includes(l))
                    return (
                      <Table.Cell key={l} className="whitespace-nowrap">
                        {i === 0 ? (
                          <>
                            <span className="text-sm text-kumo-warning">Couldn't load</span> {tryAgainLink}
                          </>
                        ) : (
                          <span className="text-kumo-subtle">–</span>
                        )}
                      </Table.Cell>
                    );
                  if (!loaded.includes(l))
                    return (
                      <Table.Cell key={l} className="text-sm text-kumo-subtle">
                        Loading…
                      </Table.Cell>
                    );
                  const t = lookup(source, l);
                  return (
                    <Table.Cell key={l}>
                      {t ? (
                        <span className={t.offBy ? "text-kumo-subtle line-through" : ""}>{translationsOf(t.term).join(" · ")}</span>
                      ) : (
                        <button
                          type="button"
                          className="cursor-pointer text-sm text-kumo-warning hover:underline"
                          onClick={() => setView({ ...view, locale: l })}
                        >
                          missing · add
                        </button>
                      )}
                    </Table.Cell>
                  );
                })}
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>
      {/* Without a row there's no cell to say it in. */}
      {rows.length === 0 && lacking.length > 0 ? (
        <p className="p-4 text-center text-sm text-kumo-warning">
          Couldn't load {lackingKey}. {tryAgainLink}
        </p>
      ) : null}
    </Card>
  );
  return (
    <div ref={area} className="flex flex-col gap-3">
      <Announcement>{announced}</Announcement>
      {stale.length > 0 ? <MaybeOutOfDate name={stale.map((locale) => label({ ...view, locale })).join(", ")} onRetry={tryAgain} /> : null}
      {table}
    </div>
  );
}
