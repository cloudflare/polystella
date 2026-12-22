import { fetchCollection, fetchCollections, Link } from "@emdash-cms/admin";
import { Banner, Button, Input, LayerCard, Select, Switch, Table } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import {
  MAX_CONTENT_FIELDS,
  type BatchJobsResponse,
  type BatchJobView,
  type CollectionPolicyResponse,
  type CollectionSettingsResponse,
} from "../../../../contracts.js";
import { errorMessage, isPolicyField, localeLabel, plural, pluginPageUrl, pluginRequest } from "../../../utils.js";
import { NewWindowIcon } from "../../../components/NewWindowLink/NewWindowLink.js";
import { InfoLabel, SectionHeader } from "../../../components/PageHeader/PageHeader.js";
import { cardStyle, mutedStyle, rowStyle, sectionStyle, stackStyle } from "../../../styles.js";
import { ErrorMessage } from "../../../components/ErrorMessage/ErrorMessage.js";
import { LocalePicker } from "../../../components/LocalePicker/LocalePicker.js";
import {
  EMPTY_JOB_SETTINGS,
  JobSettingsSection,
  jobSettingsError,
  jobSettingsPayload,
} from "../../../components/JobSettings/JobSettings.js";
import { blockTypeList } from "../../../content-translation.js";
import { BatchJobs } from "./BatchJobs.js";
import { CollectionSummary } from "./CollectionSummary.js";
import { usePublicUrlContexts } from "./BatchResults.js";
import {
  batchRunUrl,
  batchSizeError,
  collectionRunCounts,
  untranslatedBlockTypes,
  loadItems,
  saveBatchRun,
  selectedRunBlockReason,
  untranslatedLocales,
  type BatchItem,
  type CollectionTranslationStats,
  type ItemPage,
} from "./helpers.js";

const CONCURRENCY = 3;
const batchLayoutStyle: CSSProperties = { alignItems: "flex-start", display: "flex", flexWrap: "wrap", gap: 20 };
const EXISTING_CHECK_DELAY_MS = 300;
const JOB_POLL_MS = 5000;
const selectedListStyle: CSSProperties = {
  border: "1px solid var(--color-kumo-line, #ececef)",
  borderRadius: 10,
  display: "grid",
  listStyle: "none",
  margin: 0,
  maxHeight: 240,
  overflowY: "auto",
  padding: 0,
};
const selectedItemStyle: CSSProperties = { ...rowStyle, flexWrap: "nowrap", justifyContent: "space-between", padding: "6px 8px 6px 12px" };

type Scope = "all" | "selected";
type Runner = "browser" | "queue";

interface CollectionOption {
  slug: string;
  label: string;
}

interface LoadedCollection {
  policy: CollectionPolicyResponse;
  fields: string[];
}

export function BatchTab(): ReactNode {
  const [collections, setCollections] = useState<CollectionOption[] | null>(null);
  const [collectionsError, setCollectionsError] = useState<string | null>(null);
  const [collectionsReload, setCollectionsReload] = useState(0);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyReload, setPolicyReload] = useState(0);
  const [collectionStats, setCollectionStats] = useState<CollectionTranslationStats | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [collection, setCollection] = useState("");
  const [loaded, setLoaded] = useState<LoadedCollection | null>(null);
  const [locales, setLocales] = useState<string[]>([]);
  const [scope, setScope] = useState<Scope>("selected");
  const [updateExisting, setUpdateExisting] = useState(false);
  const [publish, setPublish] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState<ItemPage | null>(null);
  const [selected, setSelected] = useState<Map<string, BatchItem>>(new Map());
  const [running, setRunning] = useState(false);
  const [checkingLocales, setCheckingLocales] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runner, setRunner] = useState<Runner>("browser");
  const [serverJobs, setServerJobs] = useState<BatchJobsResponse | null>(null);
  const [jobsRefresh, setJobsRefresh] = useState(0);
  const [jobSettings, setJobSettings] = useState(EMPTY_JOB_SETTINGS);
  // The chosen locales some selected entry lacks; "checking" until known, `null` when not checked or the check failed.
  const [missingLocales, setMissingLocales] = useState<readonly string[] | "checking" | null>(null);
  // Selected entries whose custom blocks would be copied untranslated, with those block types; `null` when not checked.
  const [flaggedEntries, setFlaggedEntries] = useState<ReadonlyMap<string, string[]> | "checking" | null>(null);
  const blockChecks = useRef<{ key: string; results: Map<string, string[]> }>({ key: "", results: new Map() });
  const [leftCardHeight, setLeftCardHeight] = useState<number | null>(null);
  const leftCardRef = useRef<HTMLDivElement>(null);
  const rightColumnRef = useRef<HTMLDivElement>(null);
  const urlContexts = usePublicUrlContexts();
  const hasLayout = collections !== null && collections.length > 0;

  // The right card is at least as tall as the left card while they sit side by side.
  useEffect(() => {
    const leftCard = leftCardRef.current;
    const rightColumn = rightColumnRef.current;
    if (!hasLayout || leftCard === null || rightColumn === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const sideBySide = Math.abs(rightColumn.getBoundingClientRect().top - leftCard.getBoundingClientRect().top) < 1;
      setLeftCardHeight(sideBySide ? leftCard.offsetHeight : null);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(leftCard);
    observer.observe(rightColumn);
    return () => observer.disconnect();
  }, [hasLayout]);

  useEffect(() => {
    if (loaded === null || scope !== "selected" || updateExisting || selected.size === 0 || locales.length === 0) {
      setMissingLocales(null);
      return;
    }
    let active = true;
    setMissingLocales("checking");
    const ids = [...selected.keys()];
    const targets = loaded.policy.targetLocales.filter(({ locale }) => locales.includes(locale));
    const timer = setTimeout(() => {
      untranslatedLocales(collection, ids, targets, CONCURRENCY, () => !active)
        .then((missing) => {
          if (active) setMissingLocales(missing);
        })
        .catch(() => {
          // A failed check never blocks the run; the run itself skips what exists.
          if (active) setMissingLocales(null);
        });
    }, EXISTING_CHECK_DELAY_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [collection, loaded, scope, updateExisting, selected, locales]);

  // The warnings come from the source entry, so any chosen locale gives the same answer.
  const checkLocale = locales[0];
  useEffect(() => {
    if (loaded === null || loaded.fields.length === 0 || scope !== "selected" || selected.size === 0 || checkLocale === undefined) {
      setFlaggedEntries(null);
      return;
    }
    // Results are kept per collection and fields, so changing the selection checks only the new entries.
    const cacheKey = JSON.stringify([collection, loaded.fields]);
    if (blockChecks.current.key !== cacheKey) blockChecks.current = { key: cacheKey, results: new Map() };
    const { results } = blockChecks.current;
    const flagged = () =>
      new Map(
        [...selected.keys()].flatMap((id) => {
          const types = results.get(id) ?? [];
          return types.length === 0 ? [] : [[id, types] as const];
        }),
      );
    const unchecked = [...selected.keys()].filter((id) => !results.has(id));
    if (unchecked.length === 0) {
      setFlaggedEntries(flagged());
      return;
    }
    let active = true;
    setFlaggedEntries("checking");
    const timer = setTimeout(() => {
      void untranslatedBlockTypes(collection, unchecked, checkLocale, loaded.fields, CONCURRENCY, () => !active).then((checked) => {
        for (const [id, types] of checked) results.set(id, types);
        if (active) setFlaggedEntries(flagged());
      });
    }, EXISTING_CHECK_DELAY_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [collection, loaded, scope, selected, checkLocale]);

  useEffect(() => {
    let active = true;
    pluginRequest<BatchJobsResponse>("batch/jobs")
      .then((value) => {
        if (active) setServerJobs(value);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [jobsRefresh]);

  const jobsActive = serverJobs?.jobs.some((job) => job.status === "running") ?? false;
  useEffect(() => {
    if (!jobsActive) return;
    const timer = setInterval(() => setJobsRefresh((current) => current + 1), JOB_POLL_MS);
    return () => clearInterval(timer);
  }, [jobsActive]);

  useEffect(() => {
    let active = true;
    setCollectionsError(null);
    Promise.all([fetchCollections(), pluginRequest<CollectionSettingsResponse>("settings/collections")])
      .then(([projectCollections, settings]) => {
        if (!active) return;
        const enabled = projectCollections.filter((item) => Object.hasOwn(settings.policies, item.slug));
        setCollections(enabled.map((item) => ({ slug: item.slug, label: item.label })));
        setCollection((current) => (enabled.some((item) => item.slug === current) ? current : (enabled[0]?.slug ?? "")));
      })
      .catch((cause: unknown) => {
        if (active) setCollectionsError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [collectionsReload]);

  useEffect(() => {
    setLoaded(null);
    setLocales([]);
    setPage(null);
    setSelected(new Map());
    setError(null);
    setNotice(null);
    setCollectionStats(null);
  }, [collection]);

  // Reloads on policy saves too, keeping the selection.
  useEffect(() => {
    if (collection.length === 0) return;
    let active = true;
    setPolicyError(null);
    Promise.all([
      pluginRequest<CollectionPolicyResponse>(`policy?collection=${encodeURIComponent(collection)}`),
      fetchCollection(collection, true),
    ])
      .then(([policy, schema]) => {
        if (!active) return;
        const fields = schema.fields
          .filter((field) => isPolicyField(field, policy))
          .map((field) => field.slug)
          .slice(0, MAX_CONTENT_FIELDS);
        const available = policy.targetLocales.map(({ locale }) => locale);
        setLoaded({ policy, fields });
        setLocales((current) => current.filter((locale) => available.includes(locale)));
      })
      .catch((cause: unknown) => {
        if (active) setPolicyError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [collection, policyReload]);

  useEffect(() => {
    if (loaded === null || scope !== "selected") return;
    const { sourceLocale, targetLocales } = loaded.policy;
    if (sourceLocale === null) {
      setError("This collection has no source locale, so its entries can't be listed.");
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      loadItems(collection, sourceLocale, targetLocales, search, undefined)
        .then((next) => {
          if (active) setPage(next);
        })
        .catch((cause: unknown) => {
          if (active) setError(errorMessage(cause));
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [collection, loaded, scope, search]);

  async function loadMore(): Promise<void> {
    const sourceLocale = loaded?.policy.sourceLocale ?? null;
    if (loaded === null || sourceLocale === null || page?.nextCursor === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await loadItems(collection, sourceLocale, loaded.policy.targetLocales, search, page.nextCursor);
      setPage((current) => ({ items: [...(current?.items ?? []), ...next.items], nextCursor: next.nextCursor }));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingMore(false);
    }
  }

  async function selectUntranslated(): Promise<void> {
    if (loaded === null) return;
    setCheckingLocales(true);
    setError(null);
    setNotice(null);
    try {
      const missing = await untranslatedLocales(collection, [...selected.keys()], loaded.policy.targetLocales, CONCURRENCY);
      setLocales(missing);
      if (missing.length === 0) setNotice("The selected entries are already translated into every target locale.");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setCheckingLocales(false);
    }
  }

  // Synchronous on purpose: browsers only allow a new tab straight from the click.
  function openBrowserRun(): void {
    if (loaded === null) return;
    const { policy, fields } = loaded;
    const targets = policy.targetLocales.filter(({ locale }) => locales.includes(locale));
    const items = scope === "all" ? [] : [...selected.values()];
    const options = {
      collection,
      sourceLocale: policy.sourceLocale ?? undefined,
      fields,
      updateExisting,
      publish,
      settings: jobSettingsPayload(jobSettings),
    };
    const collectionLabel = collections?.find((item) => item.slug === collection)?.label;
    let runId: string;
    try {
      runId = saveBatchRun({
        collection,
        collectionLabel,
        scope,
        items,
        targets,
        options,
        createdAt: Date.now(),
        localeTags: policy.localeTags,
      });
    } catch (cause) {
      setError(`The run couldn't be handed to a new tab because this browser's storage is unavailable or full: ${errorMessage(cause)}`);
      return;
    }
    const url = batchRunUrl(window.location.pathname, runId);
    if (window.open(url, "_blank") === null) {
      setError(`Your browser blocked the new tab. Allow pop-ups for this site, or open ${url} yourself.`);
      return;
    }
    setSelected(new Map());
  }

  async function startServerJob(): Promise<void> {
    const entries = scope === "all" ? "every source entry" : `${selected.size} ${selected.size === 1 ? "entry" : "entries"}`;
    const flaggedCount = scope === "selected" && flaggedEntries instanceof Map ? flaggedEntries.size : 0;
    const flaggedNote =
      flaggedCount === 0 ? "" : ` ${plural(flaggedCount, "entry", "entries")} will have custom blocks copied untranslated.`;
    if (
      !window.confirm(
        `PolyStella will queue translations for ${entries} into ${plural(locales.length, "locale")} on the server. They are ${publish ? "published" : "saved as drafts"}, and existing translations are ${updateExisting ? "retranslated" : "skipped"}.${flaggedNote} Continue?`,
      )
    ) {
      return;
    }
    setRunning(true);
    setError(null);
    try {
      await pluginRequest<BatchJobView>("batch/start", {
        method: "POST",
        body: JSON.stringify({
          collection,
          locales,
          publish,
          updateExisting,
          settings: jobSettingsPayload(jobSettings),
          ...(scope === "selected" ? { entryIds: [...selected.keys()] } : {}),
        }),
      });
      setSelected(new Map());
      setJobsRefresh((current) => current + 1);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  }

  if (collections === null) {
    return collectionsError === null ? (
      <p style={sectionStyle}>Loading collections...</p>
    ) : (
      <section style={sectionStyle}>
        <ErrorMessage>{collectionsError}</ErrorMessage>
        <div>
          <Button variant="secondary" onClick={() => setCollectionsReload((current) => current + 1)}>
            Retry
          </Button>
        </div>
      </section>
    );
  }

  const policy = loaded?.policy;
  const visibleItems = page?.items ?? [];
  const allVisibleSelected = visibleItems.length > 0 && visibleItems.every((item) => selected.has(item.id));
  const someVisibleSelected = visibleItems.some((item) => selected.has(item.id));
  const runCounts = scope === "all" && collectionStats !== null ? collectionRunCounts(collectionStats, locales) : null;
  const translations = scope === "selected" ? selected.size * locales.length : (runCounts?.total ?? 0);
  // The queue stops a whole-collection job at the limit itself; everything else is refused past it.
  const sizeError = scope === "all" && runner === "queue" ? null : batchSizeError(translations);
  const chosenLocaleLabels = (policy?.targetLocales ?? [])
    .filter(({ locale }) => locales.includes(locale))
    .map(({ locale, code }) => localeLabel(locale, code));
  const blockReason =
    (jobSettingsError(jobSettings) === undefined ? null : "Fix the highlighted values in Run settings.") ??
    sizeError ??
    (scope === "selected" && Array.isArray(missingLocales)
      ? selectedRunBlockReason(selected.size, chosenLocaleLabels, missingLocales)
      : null) ??
    (runCounts === null || locales.length === 0
      ? null
      : runCounts.total === 0
        ? "This collection has no source entries to translate."
        : runCounts.toCreate === 0 && !updateExisting
          ? "Every entry already has these translations. Turn on Update existing translations to translate them again."
          : null);
  const canRun =
    !running &&
    !checkingLocales &&
    missingLocales !== "checking" &&
    flaggedEntries !== "checking" &&
    loaded !== null &&
    loaded.fields.length > 0 &&
    locales.length > 0 &&
    (scope === "all" || selected.size > 0) &&
    blockReason === null;

  function setItemSelected(item: BatchItem, checked: boolean): void {
    setSelected((current) => {
      const next = new Map(current);
      if (checked) next.set(item.id, item);
      else next.delete(item.id);
      return next;
    });
  }

  const jobs = (
    <BatchJobs
      jobs={serverJobs?.jobs ?? []}
      collectionLabels={Object.fromEntries(collections.map((item) => [item.slug, item.label]))}
      urlContexts={urlContexts}
      onChange={() => setJobsRefresh((current) => current + 1)}
    />
  );

  const flaggedTypes = flaggedEntries instanceof Map ? [...new Set([...flaggedEntries.values()].flat())].sort() : [];
  const flaggedWarning =
    scope !== "selected" || !(flaggedEntries instanceof Map) || flaggedEntries.size === 0 ? null : (
      <Banner
        variant="alert"
        size="sm"
        title={`${plural(flaggedEntries.size, "selected entry", "selected entries")} would have blocks copied untranslated`}
        description={`${flaggedTypes.length === 1 ? "Block type" : "Block types"} ${blockTypeList(flaggedTypes)} ${flaggedTypes.length === 1 ? "isn't" : "aren't"} in blockFields. If they hold text, add them to blockFields first, or leave these entries out.`}
        action={
          <Button
            size="sm"
            variant="secondary"
            disabled={running}
            onClick={() => setSelected((current) => new Map([...current].filter(([id]) => !flaggedEntries.has(id))))}
          >
            Leave them out
          </Button>
        }
      />
    );

  const runButton = (
    <div style={rowStyle}>
      <Button
        variant="primary"
        loading={running}
        disabled={!canRun}
        onClick={() => (runner === "queue" ? void startServerJob() : openBrowserRun())}
      >
        {runner === "queue" ? "Queue" : "Translate"} {scope === "all" ? "collection" : `${selected.size} selected`}
        {runner === "browser" ? (
          <>
            {" in a new tab"}
            <NewWindowIcon />
          </>
        ) : null}
      </Button>
      {blockReason === null ? null : <small style={mutedStyle}>{blockReason}</small>}
    </div>
  );

  return (
    <section style={sectionStyle}>
      <SectionHeader
        title="Batch translation"
        description={`Translate many entries at once from their latest saved source values. ${
          runner === "browser"
            ? "Browser runs open in a new tab, which must stay open until the run finishes."
            : "The server queue keeps running after you close this tab."
        }`}
      />
      {error === null ? null : <ErrorMessage>{error}</ErrorMessage>}
      {collections.length === 0 ? (
        <>
          <p style={mutedStyle}>
            Enable PolyStella for a collection first, in{" "}
            <a href={pluginPageUrl("/settings", { tab: "collections" })}>Settings, Collections</a>.
          </p>
          {jobs}
        </>
      ) : (
        <div style={batchLayoutStyle}>
          <div style={{ ...stackStyle, flex: "1 1 340px", minWidth: 0 }}>
            <div ref={leftCardRef} style={{ display: "grid" }}>
              <LayerCard style={cardStyle}>
                <div style={stackStyle}>
                  <div style={rowStyle}>
                    <div style={{ minWidth: 220 }}>
                      <Select
                        label="Collection"
                        value={collection}
                        renderValue={(value) =>
                          collections.find((item) => item.slug === value)?.label ?? (typeof value === "string" ? value : "")
                        }
                        disabled={running}
                        onValueChange={(value) => {
                          if (typeof value === "string") setCollection(value);
                        }}
                      >
                        {collections.map((item) => (
                          <Select.Option key={item.slug} value={item.slug}>
                            {item.label}
                          </Select.Option>
                        ))}
                      </Select>
                    </div>
                    <div style={{ minWidth: 220 }}>
                      <Select
                        label="Entries"
                        value={scope}
                        renderValue={(value) => (value === "selected" ? "Selected entries" : "Whole collection")}
                        disabled={running}
                        onValueChange={(value) => {
                          if (value === "all" || value === "selected") setScope(value);
                        }}
                      >
                        <Select.Option value="all">Whole collection</Select.Option>
                        <Select.Option value="selected">Selected entries</Select.Option>
                      </Select>
                    </div>
                    {serverJobs?.queueEnabled === true ? (
                      <div style={{ minWidth: 220 }}>
                        <Select
                          label="Run in"
                          value={runner}
                          renderValue={(value) => (value === "queue" ? "Server queue" : "This browser")}
                          disabled={running}
                          onValueChange={(value) => {
                            if (value === "browser" || value === "queue") setRunner(value);
                          }}
                        >
                          <Select.Option value="browser">This browser</Select.Option>
                          <Select.Option value="queue">Server queue</Select.Option>
                        </Select>
                      </div>
                    ) : null}
                  </div>
                  {policy === undefined ? (
                    policyError === null ? (
                      <span style={mutedStyle}>Loading collection settings...</span>
                    ) : (
                      <>
                        <ErrorMessage>{policyError}</ErrorMessage>
                        <div>
                          <Button size="sm" variant="secondary" onClick={() => setPolicyReload((current) => current + 1)}>
                            Retry
                          </Button>
                        </div>
                      </>
                    )
                  ) : policy.targetLocales.length === 0 ? (
                    <span style={mutedStyle}>
                      No target locales are set up yet. Add them in{" "}
                      <a href={pluginPageUrl("/settings", { tab: "translation" })}>Settings, Translation</a>.
                    </span>
                  ) : (
                    <>
                      {loaded?.fields.length === 0 ? (
                        <span style={mutedStyle}>No translatable fields are configured for this collection.</span>
                      ) : null}
                      <LocalePicker
                        legend="Target locales"
                        options={policy.targetLocales.map(({ locale, code }) => ({
                          locale,
                          label: localeLabel(locale, code),
                        }))}
                        value={locales}
                        disabled={running || checkingLocales}
                        onChange={setLocales}
                        valueTooltip={
                          scope === "selected"
                            ? "Every locale at least one selected entry is missing. Each entry is translated only into the locales it lacks, so ones it already has are skipped."
                            : undefined
                        }
                        actions={
                          scope === "selected" ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              loading={checkingLocales}
                              disabled={running || selected.size === 0}
                              onClick={() => void selectUntranslated()}
                            >
                              Select untranslated
                            </Button>
                          ) : null
                        }
                      />
                      {notice === null ? null : <small style={mutedStyle}>{notice}</small>}
                      <Switch
                        aria-label="Publish translations immediately"
                        label={
                          <InfoLabel
                            label="Publish translations immediately"
                            info="When off, translations are saved as drafts. When on, the translation's whole draft is published, including edits someone saved earlier without publishing. If publishing fails, the draft is kept and its result says why."
                          />
                        }
                        checked={publish}
                        disabled={running}
                        onCheckedChange={setPublish}
                      />
                      <Switch
                        aria-label="Update existing translations"
                        label={
                          <InfoLabel
                            label="Update existing translations"
                            info="Replaces the fields enabled for this collection in translations that already exist. Translations edited during the run are skipped."
                          />
                        }
                        checked={updateExisting}
                        disabled={running}
                        onCheckedChange={setUpdateExisting}
                      />
                      <JobSettingsSection value={jobSettings} disabled={running} onChange={setJobSettings} />
                    </>
                  )}
                </div>
              </LayerCard>
            </div>
            {flaggedWarning}
            {runButton}
            {jobs}
          </div>
          <div ref={rightColumnRef} style={{ display: "grid", flex: "2 1 520px", minHeight: leftCardHeight ?? undefined, minWidth: 0 }}>
            {scope === "all" && loaded !== null ? (
              <CollectionSummary
                collection={collection}
                label={collections.find((item) => item.slug === collection)?.label ?? collection}
                policy={loaded.policy}
                fields={loaded.fields}
                locales={locales}
                updateExisting={updateExisting}
                onStats={setCollectionStats}
              />
            ) : null}
            {scope === "selected" && policy !== undefined ? (
              <LayerCard style={cardStyle}>
                <div style={stackStyle}>
                  <Input
                    label="Search source entries"
                    placeholder="Filter by title or slug"
                    value={search}
                    disabled={running}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                  <div style={{ ...rowStyle, justifyContent: "space-between" }}>
                    <span style={mutedStyle}>{selected.size} selected</span>
                    {selected.size === 0 ? null : (
                      <Button size="sm" variant="secondary" icon={XIcon} disabled={running} onClick={() => setSelected(new Map())}>
                        Clear selection
                      </Button>
                    )}
                  </div>
                  {selected.size === 0 ? null : (
                    <ul aria-label="Selected entries" style={selectedListStyle}>
                      {[...selected.values()].map((item, index) => (
                        <li
                          key={item.id}
                          style={
                            index === 0
                              ? selectedItemStyle
                              : { ...selectedItemStyle, borderTop: "1px solid var(--color-kumo-line, #f0f0f2)" }
                          }
                        >
                          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{item.title}</span>
                          <Button
                            size="sm"
                            variant="secondary"
                            shape="square"
                            icon={XIcon}
                            aria-label={`Remove ${item.title}`}
                            disabled={running}
                            onClick={() => setItemSelected(item, false)}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                  <Table layout="fixed">
                    <Table.Header>
                      <Table.Row>
                        <Table.CheckHead
                          label="Select all shown entries"
                          checked={allVisibleSelected}
                          indeterminate={someVisibleSelected && !allVisibleSelected}
                          disabled={running || visibleItems.length === 0}
                          style={{ width: 40 }}
                          onCheckedChange={(checked) =>
                            setSelected((current) => {
                              const next = new Map(current);
                              for (const item of visibleItems) {
                                if (checked) next.set(item.id, item);
                                else next.delete(item.id);
                              }
                              return next;
                            })
                          }
                        />
                        <Table.Head>Entry</Table.Head>
                        <Table.Head>Slug</Table.Head>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {visibleItems.map((item) => (
                        <Table.Row key={item.id}>
                          <Table.CheckCell
                            label={`Select ${item.title}`}
                            checked={selected.has(item.id)}
                            disabled={running}
                            onCheckedChange={(checked) => setItemSelected(item, checked)}
                          />
                          <Table.Cell>
                            <span style={{ ...rowStyle, gap: 6 }}>
                              {item.title}
                              <Link
                                to="/content/$collection/$id"
                                params={{ collection, id: item.id }}
                                search={policy?.sourceLocale == null ? {} : { locale: policy.sourceLocale }}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Open ${item.title} in a new tab`}
                              >
                                <NewWindowIcon />
                              </Link>
                            </span>
                          </Table.Cell>
                          <Table.Cell>{item.slug === null ? <span style={mutedStyle}>No slug</span> : <code>{item.slug}</code>}</Table.Cell>
                        </Table.Row>
                      ))}
                    </Table.Body>
                  </Table>
                  {page === null ? <span style={mutedStyle}>Loading entries...</span> : null}
                  {page?.items.length === 0 ? (
                    <span style={mutedStyle}>
                      {search.trim().length === 0
                        ? "This collection has no source entries yet."
                        : `No source entries match "${search.trim()}".`}
                    </span>
                  ) : null}
                  {page?.nextCursor === undefined ? null : (
                    <div>
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={loadingMore}
                        disabled={running || loadingMore}
                        onClick={() => void loadMore()}
                      >
                        Load more
                      </Button>
                    </div>
                  )}
                </div>
              </LayerCard>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
