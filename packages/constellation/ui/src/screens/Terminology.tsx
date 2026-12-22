import { Badge, Button, Dialog, DropdownMenu, Input, Meter, Table, Tabs } from "@cloudflare/kumo";
import { MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UploadSimpleIcon, XIcon } from "@phosphor-icons/react";
import { type GlossaryEntryFlags, entryFlag } from "@cloudflare/polystella-core";
import { Fragment, useMemo, useRef, useState } from "react";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  DEFAULT_SOURCE,
  type Entity,
  SHARED,
  type Term,
  allLocales,
  effectiveDnt,
  effectiveTerms,
  entityRef,
  findOwnTerm,
  ignoresCase,
  sameScope,
  sourceLocales,
  termsOverlap,
  translationsOf,
} from "../../../src/index.js";
import { languageName, offText, refHere } from "../describe";
import { MatchingSection } from "../MatchingControls";
import { clashingTerm, editedTerm } from "../terms";
import { newId, useStore } from "../state";
import { Card, EntryStateButton, ExportMenu, ReviewNote, ScopeBadge, SectionHeader, Stat, UnmatchedMarkers } from "../ui";

type Filter = "all" | "attention" | "dnt" | "same";

const termRef = (t: Term): string => entityRef({ kind: "term", value: t });

export function Terminology() {
  const { view } = useStore();
  return view.locale === ALL_LOCALES ? <Coverage /> : <LocaleTerms />;
}

function LocaleTerms() {
  const { server, draft, view, label: labelOf, save, remove, edit, act } = useStore();
  const label = labelOf(view);
  const rows = useMemo(() => effectiveTerms(draft.terms, view, draft.projects, draft.markers, { includeOff: true }), [draft, view]);
  const beatingDnt = useMemo(() => {
    const dnt = effectiveDnt(draft.dnt, draft.terms, view, draft.projects, draft.markers);
    return new Set(
      rows
        .filter(
          ({ term: t, offBy }) => !offBy && dnt.some((d) => termsOverlap(d.entry.term, ignoresCase(d.entry), t.source, ignoresCase(t))),
        )
        .map((r) => r.term.id),
    );
  }, [draft, view, rows]);
  const importFormats = server.formats.filter((f) => f.import);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [imported, setImported] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importFormat = useRef("");

  const beatsDnt = (t: Term) => beatingDnt.has(t.id);
  const same = (t: Term) => translationsOf(t).every((translation) => translation.toLowerCase() === t.source.toLowerCase());
  const attention = (t: Term) => same(t) || t.warning !== undefined;
  const own = (t: Term) => sameScope(t.scope, view);
  // Off rows still show under All, so they can be turned back on, but never count or need attention.
  const applying = rows.filter((r) => !r.offBy);
  const counts: Record<Filter, number> = {
    all: applying.length,
    attention: applying.filter((r) => attention(r.term)).length,
    dnt: applying.filter((r) => beatsDnt(r.term)).length,
    same: applying.filter((r) => same(r.term)).length,
  };
  // The row being edited stays listed whatever the filter, so a failed save keeps its dialog and what was typed.
  const [editingSource, setEditingSource] = useState<string | null>(null);
  const shown = rows.filter(({ term: t, offBy }) => {
    if (t.source === editingSource) return true;
    if (query && !`${t.source} ${translationsOf(t).join(" ")}`.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "attention") return !offBy && attention(t);
    if (filter === "dnt") return beatsDnt(t);
    if (filter === "same") return !offBy && same(t);
    return true;
  });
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

  const moveToDnt = (t: Term) => {
    const listed = draft.dnt.some((d) => sameScope(d.scope, view) && d.term === t.source);
    void edit([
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
  };

  const importFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    setImported(null);
    const answer = await act<{ imported: number }>("/api/import", {
      format: importFormat.current,
      scope: view,
      content: await file.text(),
    });
    if (answer) setImported(`Imported ${answer.imported} ${answer.imported === 1 ? "entry" : "entries"} from ${file.name} as drafts.`);
  };

  return (
    <Card>
      <SectionHeader
        title={`Terminology · ${label}`}
        sub="Preferred translations. Sent only when the source term appears in the text, and they win over Do not translate."
        actions={
          <>
            <AddTermsDialog
              label={label}
              locale={view.locale}
              exists={(source, ignoreCase) => ownMatch(source, ignoreCase) !== undefined}
              onAdd={(terms, flags) =>
                save(...terms.map((t) => termEntity(ownMatch(t.source, entryFlag(flags, "ignoreCase")), t.source, t.translations, flags)))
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
        <Stat value={rows.filter((r) => own(r.term)).length} label={`in ${label}`} />
      </div>
      {imported ? <p className="mt-2 text-sm text-kumo-success">{imported}</p> : null}
      <div className="mt-4 flex flex-wrap items-center gap-2">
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
        <div className="relative min-w-48 flex-1">
          <MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-kumo-subtle" size={14} />
          <Input
            size="sm"
            className="w-full pl-8"
            aria-label="Search terms"
            placeholder="Search source or translation"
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
              <Table.Head>{languageName(view.locale)}</Table.Head>
              <Table.Head>From</Table.Head>
              <Table.Head />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {shown.map((r) => {
              const { term: t, replaces, offBy } = r;
              const row = { entry: t, markers: r.markers, offBy };
              return (
                // Keyed by source, so an override's optimistic row keeps its dialog (and typed values) if the save fails.
                <Table.Row key={t.source}>
                  <Table.Cell className={`font-medium ${offBy ? "text-kumo-subtle line-through" : ""}`}>{t.source}</Table.Cell>
                  <Table.Cell>
                    <span className={offBy ? "text-kumo-subtle line-through" : ""}>{translationsOf(t).join(" · ")}</span>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {beatsDnt(t) ? <Badge variant="info">Beats Do not translate</Badge> : null}
                      {same(t) ? <Badge variant="warning">Same as source</Badge> : null}
                      {t.warning ? <Badge variant="warning">{t.warning}</Badge> : null}
                      {offBy ? <Badge variant="neutral">{offText(offBy, draft.projects)}</Badge> : null}
                    </div>
                    <ReviewNote flagRef={refHere("term", row, view)} />
                    {same(t) && own(t) && replaces[0] ? (
                      <p className="mt-1 text-xs text-kumo-subtle">
                        Can't move to Do not translate: this overrides {labelOf(replaces[0].scope)}, whose translation would come back and
                        win.
                      </p>
                    ) : null}
                  </Table.Cell>
                  <Table.Cell>
                    {own(t) ? <span className="text-sm text-kumo-subtle">This layer</span> : <ScopeBadge scope={t.scope} />}
                  </Table.Cell>
                  <Table.Cell className="text-right whitespace-nowrap">
                    {same(t) && own(t) ? (
                      <Button size="xs" variant="ghost" disabled={replaces.length > 0} onClick={() => moveToDnt(t)}>
                        Move to Do not translate
                      </Button>
                    ) : null}
                    <EditTermDialog
                      term={t}
                      label={own(t) ? "Edit" : `Override for ${label}`}
                      locale={view.locale}
                      onOpenChange={(isOpen) => setEditingSource(isOpen ? t.source : null)}
                      clash={(flags) => clashingTerm(draft.terms, view, t, own(t), entryFlag(flags, "ignoreCase"))}
                      onSave={(translations, flags) =>
                        save(termEntity(own(t) ? t : ownMatch(t.source, entryFlag(flags, "ignoreCase")), t.source, translations, flags))
                      }
                    />
                    {own(t) ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        shape="square"
                        icon={<TrashIcon />}
                        aria-label={`${replaces.length > 0 ? "Reset" : "Delete"} ${t.source}`}
                        onClick={() => remove(termRef(t))}
                      />
                    ) : (
                      <EntryStateButton list="terms" row={row} />
                    )}
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
        {shown.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No terms match.</p> : null}
      </div>
      {filter === "all" ? <UnmatchedMarkers list="terms" rows={rows} /> : null}
      <p className="mt-2 text-xs text-kumo-subtle">
        Terms match in their exact capitalisation, and without other forms, unless you change that under Matching. Import adds drafts;
        Export reads what's published.
      </p>
    </Card>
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
  onOpenChange,
  onSave,
}: {
  term: Term;
  label: string;
  locale: string;
  clash: (flags: GlossaryEntryFlags) => Term | undefined;
  onOpenChange: (open: boolean) => void;
  onSave: (translations: [string, ...string[]], flags: GlossaryEntryFlags) => Promise<boolean>;
}) {
  const [open, setOpenState] = useState(false);
  const setOpen = (isOpen: boolean) => {
    setOpenState(isOpen);
    onOpenChange(isOpen);
  };
  const [busy, setBusy] = useState(false);
  const [translations, setTranslations] = useState<string[]>([]);
  const [flags, setFlags] = useState<GlossaryEntryFlags>({});
  const [first, ...others] = clean(translations);
  const clashing = clash(flags);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        if (o) {
          setTranslations(translationsOf(term));
          setFlags({ ignoreCase: term.ignoreCase, inflections: term.inflections, warnOnly: term.warnOnly });
        }
        // Closing mid-save would lose what a failed save needs to keep.
        if (o || !busy) setOpen(o);
      }}
    >
      <Dialog.Trigger
        render={
          <Button size="xs" variant="ghost" icon={<PencilSimpleIcon />}>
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
        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="primary"
            disabled={first === undefined || busy || clashing !== undefined}
            loading={busy}
            onClick={async () => {
              if (first === undefined) return;
              setBusy(true);
              const saved = await onSave([first, ...others], flags);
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
    if (exists(r.source, ignoreCase)) return "Already in this layer. Edit it in the table instead.";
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
        <Dialog.Title className="text-lg font-semibold">Add to Terminology</Dialog.Title>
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

function Coverage() {
  const { draft, view, setView, label } = useStore();
  const { project, source: contentSource } = view;
  const locales = useMemo(() => {
    const config = draft.projects[project];
    if (project === SHARED) return allLocales(draft);
    if (!config) return [];
    return contentSource === ALL_SOURCES ? config.locales : sourceLocales(config, contentSource);
  }, [draft, project, contentSource]);
  // Each locale's own view, so overrides, offs and switched-off shared terms show as they do there.
  const byLocale = useMemo(
    () =>
      new Map(
        locales.map((l) => [
          l,
          new Map(
            effectiveTerms(draft.terms, { ...view, locale: l }, draft.projects, draft.markers, { includeOff: true }).map((e) => [
              e.term.source,
              e,
            ]),
          ),
        ]),
      ),
    [draft, view, locales],
  );
  const sources = useMemo(
    () => [...new Set([...byLocale.values()].flatMap((found) => [...found.keys()]))].sort((a, b) => a.localeCompare(b)),
    [byLocale],
  );
  const [missingOnly, setMissingOnly] = useState("all");
  const [query, setQuery] = useState("");
  const lookup = (source: string, locale: string) => byLocale.get(locale)?.get(source);
  const missing = sources.filter((source) => locales.some((l) => !lookup(source, l)));
  const rows = (missingOnly === "missing" ? missing : sources).filter((source) => source.toLowerCase().includes(query.toLowerCase()));

  return (
    <Card>
      <SectionHeader
        title={`Terminology · ${label(view)}`}
        sub="Translations are per locale, so there's nothing to edit here. This shows every source term and where it's missing."
      />
      <div className="mt-4 grid gap-4 sm:grid-cols-[auto_1fr]">
        <div className="flex gap-6">
          <Stat value={sources.length} label="source terms" />
          <Stat value={locales.length} label="locales" />
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {locales.map((l) => {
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
            { value: "missing", label: `Missing somewhere ${missing.length}` },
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
            {rows.map((source) => (
              <Table.Row key={source}>
                <Table.Cell className="font-medium">{source}</Table.Cell>
                {locales.map((l) => {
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
    </Card>
  );
}
