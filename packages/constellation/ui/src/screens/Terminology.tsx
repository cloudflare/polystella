import { Badge, Button, Checkbox, Dialog, DropdownMenu, Input, Meter, Switch, Table, Tabs } from "@cloudflare/kumo";
import { MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UploadSimpleIcon, XIcon } from "@phosphor-icons/react";
import { Fragment, useMemo, useRef, useState } from "react";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type Entity,
  SHARED,
  type Term,
  allLocales,
  effectiveDnt,
  effectiveTerms,
  entityRef,
  pluralsOn,
  sameScope,
  sourceLocales,
  termsOverlap,
} from "../../../src/index.js";
import { languageName, offText, refHere } from "../describe";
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
        .filter(({ term: t, offBy }) => !offBy && dnt.some((d) => termsOverlap(d.entry.term, d.entry.matchCase, t.source, t.matchCase)))
        .map((r) => r.term.id),
    );
  }, [draft, view, rows]);
  const importFormats = server.formats.filter((f) => f.import);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [imported, setImported] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importFormat = useRef("");
  const cancelEdit = useRef(false);

  const beatsDnt = (t: Term) => beatingDnt.has(t.id);
  const same = (t: Term) => t.source.toLowerCase() === t.translation.toLowerCase();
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
  const shown = rows.filter(({ term: t, offBy }) => {
    if (query && !`${t.source} ${t.translation}`.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "attention") return !offBy && attention(t);
    if (filter === "dnt") return beatsDnt(t);
    if (filter === "same") return !offBy && same(t);
    return true;
  });
  const ownMatch = (source: string) => draft.terms.find((t) => own(t) && t.source.toLowerCase() === source.trim().toLowerCase());

  /** Updates this layer's entry for `source`, or adds one (an override when a lower layer has the term). */
  const termEntity = (source: string, translation: string, matchCase: boolean, plurals?: boolean | undefined): Entity => {
    const existing = ownMatch(source);
    if (!existing) return { kind: "term", value: { id: newId(), scope: view, source, translation, matchCase, plurals } };
    const { warning: _warning, ...rest } = existing;
    return { kind: "term", value: { ...rest, translation } };
  };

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
                // Keeps how the term matched: terminology matches plurals unless turned off, Do not translate doesn't.
                value: { id: newId(), scope: view, term: t.source, matchCase: t.matchCase, plurals: pluralsOn(t) },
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

  const saveEdit = async (t: Term) => {
    const translation = text.trim();
    setEditing(null);
    if (!translation || translation === t.translation) return;
    // Reopen with what was typed, so a failed save doesn't lose it.
    if (!(await save(termEntity(t.source, translation, t.matchCase, t.plurals)))) {
      setEditing(t.id);
      setText(translation);
    }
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
              exists={(source) => ownMatch(source) !== undefined}
              onAdd={(terms) => save(...terms.map((t) => termEntity(t.source, t.translation, t.matchCase)))}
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
            <ExportMenu project={view.project} locale={view.locale} />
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
              <Table.Head>Match case</Table.Head>
              <Table.Head title="Also match plural forms">Plurals</Table.Head>
              <Table.Head>From</Table.Head>
              <Table.Head />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {shown.map((r) => {
              const { term: t, replaces, offBy } = r;
              const row = { entry: t, markers: r.markers, offBy };
              return (
                <Table.Row key={t.id}>
                  <Table.Cell className={`font-medium ${offBy ? "text-kumo-subtle line-through" : ""}`}>{t.source}</Table.Cell>
                  <Table.Cell>
                    {editing === t.id ? (
                      <Input
                        size="sm"
                        autoFocus
                        aria-label={`Translation for ${t.source}`}
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        onBlur={() => {
                          if (cancelEdit.current) setEditing(null);
                          else void saveEdit(t);
                          cancelEdit.current = false;
                        }}
                        onKeyDown={(e) => {
                          // Both keys end through blur, so the edit saves or cancels exactly once.
                          if (e.key === "Escape") cancelEdit.current = true;
                          if ((e.key === "Enter" && !e.nativeEvent.isComposing) || e.key === "Escape") e.currentTarget.blur();
                        }}
                      />
                    ) : (
                      t.translation
                    )}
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
                    <Switch
                      size="sm"
                      aria-label={`Match case for ${t.source}`}
                      checked={t.matchCase}
                      disabled={!own(t)}
                      onCheckedChange={() => save({ kind: "term", value: { ...t, matchCase: !t.matchCase } })}
                    />
                  </Table.Cell>
                  <Table.Cell>
                    <Switch
                      size="sm"
                      aria-label={`Match plurals for ${t.source}`}
                      checked={pluralsOn(t)}
                      disabled={!own(t)}
                      onCheckedChange={() => save({ kind: "term", value: { ...t, plurals: !pluralsOn(t) } })}
                    />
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
                    <Button
                      size="xs"
                      variant="ghost"
                      icon={<PencilSimpleIcon />}
                      onClick={() => {
                        setEditing(t.id);
                        setText(t.translation);
                      }}
                    >
                      {own(t) ? "Edit" : `Override for ${label}`}
                    </Button>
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
        English plurals are matched too (“data centers”). Do not translate entries need an exact match. Import adds drafts; Export reads
        what's published.
      </p>
    </Card>
  );
}

interface NewTerm {
  key: string;
  source: string;
  translation: string;
  matchCase: boolean;
}

const blankTerm = (): NewTerm => ({ key: newId(), source: "", translation: "", matchCase: false });

function AddTermsDialog({
  label,
  locale,
  exists,
  onAdd,
}: {
  label: string;
  locale: string;
  exists: (source: string) => boolean;
  onAdd: (terms: NewTerm[]) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState([blankTerm()]);
  const trimmed = rows.map((r) => ({ ...r, source: r.source.trim(), translation: r.translation.trim() }));
  const problem = (r: NewTerm, i: number): string | undefined => {
    if (!r.source && !r.translation) return undefined;
    if (!r.source || !r.translation) return r.source ? "Needs a translation." : "Needs the source term.";
    if (exists(r.source)) return "Already in this layer. Edit it in the table instead.";
    if (trimmed.findIndex((o) => o.source.toLowerCase() === r.source.toLowerCase()) !== i)
      return "Listed twice. Only the first one is added.";
    return undefined;
  };
  const ready = trimmed.filter((r, i) => r.source && r.translation && !problem(r, i));
  const incomplete = trimmed.some((r) => Boolean(r.source) !== Boolean(r.translation));
  const setRow = (key: string, patch: Partial<NewTerm>) => setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const close = () => {
    setOpen(false);
    setRows([blankTerm()]);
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
        <div className="mt-4 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1.5">
          <span className="text-xs font-medium text-kumo-subtle">Source</span>
          <span className="text-xs font-medium text-kumo-subtle">{languageName(locale)}</span>
          <span className="text-xs font-medium text-kumo-subtle">Match case</span>
          <span />
          {rows.map((r, i) => {
            const hint = problem(trimmed[i] ?? r, i);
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
                <Input
                  size="sm"
                  aria-label={`Translation ${i + 1}`}
                  placeholder="Translation"
                  value={r.translation}
                  onChange={(e) => setRow(r.key, { translation: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && i === rows.length - 1) setRows((prev) => [...prev, blankTerm()]);
                  }}
                />
                <div className="flex justify-center">
                  <Checkbox
                    aria-label={`Match case ${i + 1}`}
                    checked={r.matchCase}
                    onCheckedChange={(c) => setRow(r.key, { matchCase: c })}
                  />
                </div>
                <Button
                  size="xs"
                  variant="ghost"
                  shape="square"
                  icon={<XIcon />}
                  aria-label={`Remove row ${i + 1}`}
                  disabled={rows.length === 1}
                  onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
                />
                {hint ? <p className="col-span-4 -mt-0.5 mb-1 text-xs text-kumo-warning">{hint}</p> : null}
              </Fragment>
            );
          })}
        </div>
        <Button className="mt-3" size="sm" variant="ghost" icon={<PlusIcon />} onClick={() => setRows((prev) => [...prev, blankTerm()])}>
          Add row
        </Button>
        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="primary"
            disabled={ready.length === 0 || incomplete || busy}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              const added = await onAdd(ready);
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

// Source, then project, then shared: the first term found for a source text and locale wins, as in a locale view.
const layerRank = (t: Term): number => (t.scope.project === SHARED ? 2 : t.scope.source === ALL_SOURCES ? 1 : 0);

function Coverage() {
  const { draft, view, setView, label } = useStore();
  const { project, source: contentSource } = view;
  const config = draft.projects[project];
  const locales =
    project === SHARED
      ? allLocales(draft)
      : !config
        ? []
        : contentSource === ALL_SOURCES
          ? config.locales
          : sourceLocales(config, contentSource);
  const usesShared = project === SHARED || config?.useShared.terms !== false;
  const terms = useMemo(
    () =>
      draft.terms
        .filter(
          (t) =>
            (t.scope.project === SHARED && usesShared) ||
            (t.scope.project === project && (t.scope.source === ALL_SOURCES || t.scope.source === contentSource)),
        )
        .sort((a, b) => layerRank(a) - layerRank(b)),
    [draft.terms, project, contentSource, usesShared],
  );
  const sources = useMemo(() => [...new Set(terms.map((t) => t.source))].sort((a, b) => a.localeCompare(b)), [terms]);
  const [missingOnly, setMissingOnly] = useState("all");
  const [query, setQuery] = useState("");
  const bySourceLocale = useMemo(() => {
    const found = new Map<string, Term>();
    for (const t of terms) {
      const key = `${t.source}|${t.scope.locale}`;
      if (!found.has(key)) found.set(key, t);
    }
    return found;
  }, [terms]);
  const lookup = (source: string, locale: string) => bySourceLocale.get(`${source}|${locale}`);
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
            const n = sources.filter((source) => lookup(source, l)).length;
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
                        t.translation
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
