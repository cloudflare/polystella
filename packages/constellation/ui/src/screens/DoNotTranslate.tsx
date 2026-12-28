import { Badge, Button, Dialog, Input, InputArea, Tabs } from "@cloudflare/kumo";
import { DownloadSimpleIcon, MagnifyingGlassIcon, PlusIcon, TrashIcon, UploadSimpleIcon } from "@phosphor-icons/react";
import { type GlossaryEntryFlags, entryFlag } from "@cloudflare/polystella-core";
import { useMemo, useRef, useState } from "react";
import {
  ALL_LOCALES,
  type DntEntry,
  type Entity,
  effectiveDnt,
  entityRef,
  ignoresCase,
  sameScope,
  scopeKey,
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
import { differingFlags } from "../describe";
import { type EntryRow, dntRows, offCount, rowKey, visibleRows } from "../glossary-view";
import { MatchingDialog, MatchingSection } from "../MatchingControls";
import { newId, saveFile, useGlossary, useStore } from "../state";
import { Card, DialogError, EntryStateButton, SectionHeader, Stat, UnmatchedMarkers } from "../ui";

type Filter = "all" | "exceptions" | "warnings";

const dntRef = (entry: DntEntry): string => entityRef({ kind: "dnt", value: entry });

/** Reads the picked file as JSON, telling the user when it isn't. Clears the input so the same file can be picked again. */
async function readPickedJson(input: HTMLInputElement, fail: (message: string) => void): Promise<unknown> {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return undefined;
  try {
    return JSON.parse(await file.text());
  } catch {
    fail(`${file.name} isn't valid JSON.`);
    return undefined;
  }
}

export function DoNotTranslate() {
  const { view, label: labelOf, save, edit, remove, setError } = useStore();
  const { draft } = useGlossary();
  const rows = useMemo(
    () => dntRows(effectiveDnt(draft.dnt, draft.terms, view, draft.projects, draft.markers, { includeOff: true })),
    [draft, view],
  );
  const pending = usePending();
  const [showDetails, setShowDetails] = useShowDetails();
  const { selected, select, close, list, rowRef } = useRowSelection(view);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const label = labelOf(view);

  const isOwn = (r: EntryRow<DntEntry>) => sameScope(r.entry.scope, view);
  // Off rows never count. They only show with details on, or when someone has to act on them.
  const applying = rows.filter((r) => !r.offBy);
  const counts: Record<Filter, number> = {
    all: applying.length,
    exceptions: applying.filter((r) => r.beatenBy).length,
    warnings: applying.filter((r) => r.duplicateOf).length,
  };
  const matchesFilter = (r: EntryRow<DntEntry>) => {
    if (query && !r.entry.term.toLowerCase().includes(query.toLowerCase())) return false;
    if (filter === "exceptions") return r.beatenBy && !r.offBy;
    if (filter === "warnings") return r.duplicateOf && !r.offBy;
    return true;
  };
  // The open row stays listed whatever the filter.
  const shown = visibleRows(rows, view, pending, { showDetails, selected }).filter((r) => rowKey(r) === selected || matchesFilter(r));
  const current = selected === null ? undefined : rows.find((r) => rowKey(r) === selected);
  // Two entries clash when they can match the same text, so with exact case "api" and "API" can both be listed.
  const exists = (term: string, ignoreCase: boolean) =>
    rows.some((r) => !r.offBy && termsOverlap(r.entry.term, ignoresCase(r.entry), term.trim(), ignoreCase));

  const addTerms = (terms: string[], flags: GlossaryEntryFlags): Promise<boolean> =>
    save(...terms.map((term): Entity => ({ kind: "dnt", value: { id: newId(), scope: view, term, ...flags } })));

  const importFile = async (input: HTMLInputElement) => {
    const parsed = await readPickedJson(input, setError);
    if (parsed === undefined) return;
    if (!Array.isArray(parsed)) return setError('Expected a JSON list of terms, like ["Acme Cloud", "WidgetDB"].');
    const terms = parsed.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim());
    await addTerms(
      terms.filter((t, i) => !exists(t, false) && terms.findIndex((o) => o === t) === i),
      {},
    );
  };

  return (
    <ListDetail
      list={
        <Card>
          <SectionHeader
            title={`Do not translate · ${label}`}
            sub={
              view.locale === ALL_LOCALES
                ? "Terms the model keeps in English. Locale and project layers can add terms, or turn inherited ones off."
                : "Everything that applies here. A preferred translation wins over this list."
            }
            actions={
              <>
                <AddTermsDialog label={label} exists={exists} onAdd={addTerms} />
                <input ref={fileInput} type="file" accept="application/json" hidden onChange={(e) => void importFile(e.currentTarget)} />
                <Button size="sm" icon={<UploadSimpleIcon />} onClick={() => fileInput.current?.click()}>
                  Import JSON
                </Button>
                <Button
                  size="sm"
                  icon={<DownloadSimpleIcon />}
                  onClick={() =>
                    saveFile(
                      new Blob(
                        [
                          JSON.stringify(
                            rows.filter((r) => !r.offBy && !r.beatenBy).map((r) => r.entry.term),
                            null,
                            2,
                          ),
                        ],
                        {
                          type: "application/json",
                        },
                      ),
                      `do-not-translate.${scopeKey(view).replaceAll(":", ".")}.json`,
                    )
                  }
                >
                  Export JSON
                </Button>
              </>
            }
          />
          <div className="mt-3 flex flex-wrap gap-6">
            <Stat value={counts.all} label="terms apply here" />
            <Stat value={applying.filter(isOwn).length} label={`added in ${label}`} />
            <Stat value={counts.exceptions} label="won by a preferred translation" />
            <Stat value={counts.warnings} label="terms with a case duplicate" />
          </div>

          <div className="mt-4">
            <Tabs
              variant="segmented"
              size="sm"
              value={filter}
              onValueChange={(v) => setFilter(v as Filter)}
              tabs={(
                [
                  ["all", "All"],
                  ["exceptions", "Won by a preferred translation"],
                  ["warnings", "Warnings"],
                ] as const
              ).map(([value, text]) => ({
                value,
                label: (
                  <span>
                    {text} <span className="text-kumo-subtle tabular-nums">{counts[value]}</span>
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
                aria-label="Search terms"
                placeholder="Search terms"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <ShowDetailsSwitch on={showDetails} onChange={setShowDetails} off={offCount(rows)} />
          </div>

          <ul ref={list} tabIndex={-1} aria-label="Do not translate" className="mt-3 flex flex-col outline-none">
            {shown.map((r) => {
              const key = rowKey(r);
              return (
                <EntryRowButton
                  key={key}
                  selected={selected === key}
                  dimmed={showDetails && r.offBy !== undefined}
                  rowRef={rowRef(key)}
                  onSelect={() => select(key)}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{r.entry.term}</span>
                    <RowBadges row={r} view={view} pending={pending} showDetails={showDetails}>
                      <DntNotes row={r} />
                    </RowBadges>
                  </div>
                </EntryRowButton>
              );
            })}
          </ul>
          {shown.length === 0 ? <p className="p-4 text-center text-sm text-kumo-subtle">No terms match.</p> : null}
          {filter === "all" ? <UnmatchedMarkers list="dnt" rows={rows} /> : null}
        </Card>
      }
      detail={
        current ? (
          <EntryDetail key={selected} row={current} view={view} title={current.entry.term} pending={pending} onClose={close}>
            <DntBody
              row={current}
              onSave={({ ignoreCase, inflections, warnOnly }, opened) =>
                edit([
                  {
                    after: { kind: "dnt", value: { ...opened, ignoreCase, inflections, warnOnly } },
                    base: { kind: "dnt", value: opened },
                  },
                ])
              }
              onDelete={async () => {
                if ((await remove(dntRef(current.entry))) && current.replaces.length === 0) close();
              }}
            />
          </EntryDetail>
        ) : (
          <EmptyDetail />
        )
      }
    />
  );
}

function DntNotes({ row }: { row: EntryRow<DntEntry> }) {
  return (
    <>
      {row.beatenBy && !row.offBy ? (
        <Badge variant="info">Preferred translation wins: “{translationsOf(row.beatenBy).join(" · ")}”</Badge>
      ) : null}
      {row.duplicateOf && !row.offBy ? <Badge variant="warning">Same as “{row.duplicateOf}” apart from case</Badge> : null}
    </>
  );
}

function DntBody({
  row,
  onSave,
  onDelete,
}: {
  row: EntryRow<DntEntry>;
  onSave: (flags: GlossaryEntryFlags, opened: DntEntry) => Promise<boolean>;
  onDelete: () => Promise<void>;
}) {
  const { view } = useStore();
  const flags = differingFlags(row.entry);
  const isOwn = sameScope(row.entry.scope, view);
  return (
    <>
      <p className="text-sm text-kumo-subtle">
        {flags.length > 0 ? flags.map((f) => f.label).join(", ") : "Exact capitalisation, no other forms"}
      </p>
      <div className="mt-2 flex flex-wrap gap-1 empty:hidden">
        <DntNotes row={row} />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {isOwn ? (
          <>
            <MatchingDialog term={row.entry.term} kind="dnt" flags={row.entry} onSave={onSave} />
            <Button size="sm" variant="secondary-destructive" icon={<TrashIcon />} onClick={() => void onDelete()}>
              {row.replaces.length > 0 ? "Reset" : "Delete"}
            </Button>
          </>
        ) : (
          <EntryStateButton list="dnt" row={row} />
        )}
      </div>
    </>
  );
}

function AddTermsDialog({
  label,
  exists,
  onAdd,
}: {
  label: string;
  exists: (term: string, ignoreCase: boolean) => boolean;
  onAdd: (terms: string[], flags: GlossaryEntryFlags) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [flags, setFlags] = useState<GlossaryEntryFlags>({});
  const lines = text
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
  const ignoreCase = entryFlag(flags, "ignoreCase");
  const terms = lines.filter((t, i) => lines.findIndex((o) => termsOverlap(o, ignoreCase, t, ignoreCase)) === i);
  const fresh = terms.filter((t) => !exists(t, ignoreCase));

  const close = () => {
    setOpen(false);
    setText("");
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
      <Dialog className="p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold">Add to Do not translate</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
          Adds to {label}. One term per line, or paste a whole list.
        </Dialog.Description>
        <InputArea
          className="mt-4 font-mono"
          rows={6}
          label="Terms"
          placeholder={"Acme Cloud\nWidgetDB\nOAuth"}
          value={text}
          onValueChange={setText}
        />
        <MatchingSection term={terms[0] ?? "Acme Cloud"} kind="dnt" flags={flags} onChange={setFlags} />
        {terms.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {terms.map((t) =>
              exists(t, ignoreCase) ? (
                <Badge key={t} variant="neutral">
                  <span className="line-through">{t}</span>&nbsp;already on the list
                </Badge>
              ) : (
                <Badge key={t} variant="outline">
                  {t}
                </Badge>
              ),
            )}
          </div>
        ) : null}
        <DialogError />
        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="primary"
            disabled={fresh.length === 0 || busy}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              const added = await onAdd(fresh, flags);
              setBusy(false);
              if (added) close();
            }}
          >
            {fresh.length > 1 ? `Add ${fresh.length} terms` : "Add term"}
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
