import { Badge, Banner, Button, LayerCard } from "@cloudflare/kumo";
import { CheckCircleIcon, StopCircleIcon, WarningCircleIcon, XCircleIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { errorMessage, localeLabel, plural, pluginPageUrl, rememberLocaleTags } from "../utils.js";
import { PageTitle, SectionHeader, UsageTooltip } from "../components/PageHeader/PageHeader.js";
import { mutedStyle, pageStyle, rowStyle, sectionStyle, stackStyle } from "../styles.js";
import { addTranslationUsage, type BatchJobSettings, type TranslationUsage } from "../../contracts.js";
import { ErrorMessage } from "../components/ErrorMessage/ErrorMessage.js";
import { usePublicUrlContexts } from "./tabs/BatchTab/BatchResults.js";
import {
  type DetailTab,
  EntryItem,
  JobDetailTabs,
  JobMeta,
  JobProgress,
  jobHeaderStyle,
  listStyle,
  ResultGroup,
  ResultItem,
  startedAt,
} from "./tabs/BatchTab/JobParts.js";
import { OutcomeCounts, visuallyHiddenStyle } from "./tabs/BatchTab/Outcome.js";
import { RetryForm } from "./tabs/BatchTab/RetryForm.js";
import {
  batchJobKey,
  batchRunEndState,
  batchSizeError,
  canRetryResult,
  clearBatchRun,
  countOutcomes,
  groupResultsByEntry,
  isWrittenResult,
  jobsLeft,
  loadAllItems,
  planBatchJobs,
  planRetry,
  readBatchRun,
  runBatchJob,
  runBatchJobs,
  type BatchItem,
  type BatchJob,
  type BatchResult,
  type BatchRunEndState,
  type BatchRunPlan,
  type PublicUrlContext,
} from "./tabs/BatchTab/helpers.js";

const CONCURRENCY = 3;

/** A browser batch run in its own tab, opened from the Batch translation page. */
export function BatchRunPage(): ReactNode {
  const [runId] = useState(() => new URLSearchParams(window.location.search).get("run"));
  const [plan] = useState<BatchRunPlan | null>(() => {
    const stored = runId === null ? null : readBatchRun(runId);
    rememberLocaleTags(stored?.localeTags);
    return stored;
  });
  const [items, setItems] = useState<BatchItem[] | null>(plan?.scope === "selected" ? plan.items : null);
  const [started, setStarted] = useState(false);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [planned, setPlanned] = useState<BatchJob[]>([]);
  const [results, setResults] = useState<BatchResult[]>([]);
  // Kept apart from `results` so retried rows still count the tokens their first attempt spent.
  const [usage, setUsage] = useState<TranslationUsage | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<BatchJobSettings | null>(plan?.options.settings ?? null);
  // A single row's Retry keeps its key apart, so the picked selection stays as it was.
  const [retrying, setRetrying] = useState<"run" | "picked" | { key: string } | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const stopRequested = useRef(false);
  const urlContexts = usePublicUrlContexts();

  useEffect(() => {
    if (plan === null || plan.scope !== "all") return;
    const { sourceLocale } = plan.options;
    if (sourceLocale === undefined) {
      setError("PolyStella could not tell which locale holds the source entries. Reload the Batch translation page and start again.");
      return;
    }
    let active = true;
    loadAllItems(plan.collection, sourceLocale, plan.targets)
      .then((loaded) => {
        if (active) setItems(loaded);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [plan]);

  useEffect(() => {
    if (!running) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  async function run(jobs: readonly BatchJob[], runSettings: BatchJobSettings | null): Promise<void> {
    if (plan === null) return;
    setError(null);
    setRunning(true);
    stopRequested.current = false;
    setStopping(false);
    try {
      await runBatchJobs(
        jobs,
        CONCURRENCY,
        async (job) => {
          const result = await runBatchJob(job, { ...plan.options, settings: runSettings });
          setResults((current) => [...current, result]);
          setUsage((current) => addTranslationUsage(current, result.usage));
        },
        () => stopRequested.current,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRunning(false);
      setStopping(false);
    }
  }

  function start(): void {
    if (plan === null || runId === null || items === null) return;
    const jobs = planBatchJobs(items, plan.targets);
    // A reload must not silently start the same run again.
    clearBatchRun(runId);
    setStarted(true);
    setPlanned(jobs);
    void run(jobs, settings);
  }

  function continueRun(): void {
    // Entries that never started belong to the run, not to a retry, so they keep the run's own settings.
    void run(jobsLeft(planned, results), plan?.options.settings ?? null);
  }

  function retry(retrySettings: BatchJobSettings | null, redo: boolean): void {
    const only = retrying === "picked" ? picked : retrying !== null && typeof retrying === "object" ? new Set([retrying.key]) : undefined;
    const next = planRetry(planned, results, redo, only);
    setPlanned(next.planned);
    setResults(next.results);
    setSettings(retrySettings);
    if (retrying === "picked") setPicked(new Set());
    setRetrying(null);
    void run(next.jobs, retrySettings);
  }

  if (plan === null) {
    return (
      <main style={pageStyle}>
        <PageTitle>PolyStella</PageTitle>
        <SectionHeader
          title="Batch run"
          description={
            <>
              This run was already started or has expired. Start a new one from{" "}
              <a href={pluginPageUrl("/batch-translation")}>Batch translation</a>.
            </>
          }
        />
      </main>
    );
  }

  const written = results.filter(isWrittenResult).length;
  const counts = countOutcomes(results);
  const total = planned.length;
  const left = total - results.length;
  const endState = batchRunEndState({ started, running, total, done: results.length, counts, error });
  const endHeadline = endState === null ? "" : `${endState.title}${endState.detail === null ? "" : ` · ${endState.detail}`}`;
  const sizeError = items === null ? null : batchSizeError(items.length * plan.targets.length);
  const status = runStatus(started, running, stopping, endState);

  return (
    <main style={pageStyle}>
      <PageTitle>PolyStella</PageTitle>
      <section style={sectionStyle}>
        <SectionHeader title="Batch run" />
        {endState === null ? (
          <Banner
            variant="alert"
            title="Keep this tab open"
            description="The translations run in this browser tab. Closing it, reloading it, or leaving this page stops the run after the translations in progress."
          />
        ) : (
          <EndBanner state={endState} usage={usage} />
        )}
        <div role="status" aria-live="polite" style={visuallyHiddenStyle}>
          {endState === null ? "" : `${endHeadline}. ${endState.description}`}
        </div>
        {error === null ? null : <ErrorMessage>{error}</ErrorMessage>}
        <LayerCard style={{ overflow: "hidden", padding: 0 }}>
          <div style={{ ...jobHeaderStyle, gridTemplateColumns: "minmax(0, 1fr) auto" }}>
            <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
              <div style={rowStyle}>
                <strong>{`${plan.collectionLabel ?? plan.collection} · ${startedAt(plan.createdAt)}`}</strong>
                <Badge variant={status.variant}>{status.label}</Badge>
              </div>
              <JobMeta
                locales={plan.targets.map(({ locale, code }) => localeLabel(locale, code))}
                entries={
                  items !== null ? plural(items.length, "entry", "entries") : error === null ? "Loading entries..." : "Entries not loaded"
                }
                publish={plan.options.publish}
                updateExisting={plan.options.updateExisting}
                settings={settings}
              />
            </div>
            <JobProgress
              counts={counts}
              done={results.length}
              total={started ? total : (items?.length ?? 0) * plan.targets.length}
              usage={usage}
            />
          </div>
          <div style={runBodyStyle}>
            {started ? <OutcomeCounts counts={counts} /> : null}
            <RunTabs
              collection={plan.collection}
              items={items}
              results={results}
              urlContext={urlContexts[plan.collection]}
              picking={
                running
                  ? undefined
                  : {
                      picked,
                      toggle(key, checked) {
                        setPicked((current) => {
                          const next = new Set(current);
                          if (checked) next.add(key);
                          else next.delete(key);
                          return next;
                        });
                      },
                      retryOne(key) {
                        setRetrying({ key });
                      },
                    }
              }
            />
            <div style={rowStyle}>
              {started ? null : (
                <>
                  <Button variant="primary" disabled={items === null || items.length === 0 || sizeError !== null} onClick={start}>
                    Start translating
                  </Button>
                  {sizeError === null ? null : <small style={mutedStyle}>{sizeError}</small>}
                </>
              )}
              {running ? (
                <Button
                  variant="secondary"
                  disabled={stopping}
                  onClick={() => {
                    stopRequested.current = true;
                    setStopping(true);
                  }}
                >
                  {stopping ? "Stopping after current entries..." : "Stop"}
                </Button>
              ) : null}
              {stopping && running ? (
                <small style={mutedStyle}>Translations already started finish first. With a slow model, that can take a few minutes.</small>
              ) : null}
              {started && !running && retrying === null && left > 0 ? (
                <Button variant="primary" onClick={continueRun}>
                  Translate the {left} left
                </Button>
              ) : null}
              {!running && retrying === null && (counts.failed > 0 || written > 0) ? (
                <Button variant="secondary" onClick={() => setRetrying("run")}>
                  Retry
                </Button>
              ) : null}
              {!running && retrying === null && picked.size > 0 ? (
                <>
                  <Button variant="secondary" onClick={() => setRetrying("picked")}>
                    Retry {plural(picked.size, "selected translation")}
                  </Button>
                  <Button variant="ghost" onClick={() => setPicked(new Set())}>
                    Clear selection
                  </Button>
                </>
              ) : null}
            </div>
            {retrying !== null && !running ? (
              <RetryForm
                key={typeof retrying === "string" ? retrying : retrying.key}
                picked={retrying === "run" ? undefined : retrying === "picked" ? picked.size : 1}
                failed={counts.failed}
                written={written}
                initialSettings={settings}
                working={false}
                onRetry={retry}
                onCancel={() => setRetrying(null)}
              />
            ) : null}
          </div>
        </LayerCard>
      </section>
    </main>
  );
}

const END_ICONS = { success: CheckCircleIcon, warning: WarningCircleIcon, neutral: StopCircleIcon, error: XCircleIcon } as const;
const END_TONES: Record<BatchRunEndState["tone"], { color: string; background: string; border: string }> = {
  success: {
    color: "var(--color-kumo-success, #16a34a)",
    background: "var(--color-kumo-success-tint, #ecfdf3)",
    border: "color-mix(in oklab, var(--color-kumo-success, #16a34a) 35%, transparent)",
  },
  warning: {
    color: "var(--color-kumo-warning, #d97706)",
    background: "var(--color-kumo-warning-tint, #fffbeb)",
    border: "color-mix(in oklab, var(--color-kumo-warning, #d97706) 40%, transparent)",
  },
  neutral: {
    color: "var(--color-kumo-neutral-450, #71717a)",
    background: "var(--color-kumo-tint, #f7f7f8)",
    border: "var(--color-kumo-line, #e4e4e7)",
  },
  error: {
    color: "var(--color-kumo-danger, #dc2626)",
    background: "var(--color-kumo-danger-tint, #fef2f2)",
    border: "color-mix(in oklab, var(--color-kumo-danger, #dc2626) 35%, transparent)",
  },
};

/** How the run ended: a tinted box with a filled icon, the title and its counts, and what to do next. */
function EndBanner({ state, usage }: { state: BatchRunEndState; usage: TranslationUsage | undefined }): ReactNode {
  const tone = END_TONES[state.tone];
  const Icon = END_ICONS[state.tone];
  return (
    <div style={{ ...endBannerStyle, background: tone.background, borderColor: tone.border }}>
      <Icon size={28} weight="fill" aria-hidden="true" style={{ color: tone.color, flexShrink: 0 }} />
      <div style={{ display: "grid", gap: 2 }}>
        <span>
          <strong>{state.title}</strong>
          {state.detail === null ? null : (
            <>
              {" · "}
              <UsageTooltip usage={usage}>{state.detail}</UsageTooltip>
            </>
          )}
        </span>
        <span>{state.description}</span>
      </div>
    </div>
  );
}

type StatusVariant = "secondary" | "info" | "success" | "warning" | "error";
const END_VARIANTS: Record<BatchRunEndState["tone"], StatusVariant> = {
  success: "success",
  warning: "warning",
  neutral: "secondary",
  error: "error",
};

function runStatus(
  started: boolean,
  running: boolean,
  stopping: boolean,
  endState: BatchRunEndState | null,
): { variant: StatusVariant; label: string } {
  if (!started) return { variant: "secondary", label: "Not started" };
  if (running || endState === null) return { variant: "info", label: stopping ? "Stopping" : "Running" };
  return { variant: END_VARIANTS[endState.tone], label: endState.title };
}

const ROWS_PER_STEP = 100;
function RunTabs({
  collection,
  items,
  results,
  urlContext,
  picking,
}: {
  collection: string;
  items: readonly BatchItem[] | null;
  results: readonly BatchResult[];
  urlContext: PublicUrlContext | undefined;
  picking: { picked: ReadonlySet<string>; toggle(key: string, checked: boolean): void; retryOne(key: string): void } | undefined;
}): ReactNode {
  const failed = results.filter((result) => result.outcome === "failed");
  const tabs: Array<{ value: DetailTab; label: string }> = [
    ...(items === null ? [] : [{ value: "entries" as const, label: `Entries (${items.length})` }]),
    ...(results.length === 0 ? [] : [{ value: "results" as const, label: `Results (${results.length})` }]),
    ...(failed.length === 0 ? [] : [{ value: "failures" as const, label: `Failures (${failed.length})` }]),
  ];
  const [chosen, setChosen] = useState<DetailTab | null>(null);
  const [shown, setShown] = useState(ROWS_PER_STEP);
  const [firstOpen, setFirstOpen] = useState<Partial<Record<"results" | "failures", string>>>({});
  // Once results arrive they're what the run is about, so they open by default.
  const active = tabs.find((tab) => tab.value === chosen)?.value ?? (results.length > 0 ? "results" : tabs[0]?.value);
  const rows = active === "failures" ? failed : results;
  const tabKey = active === "failures" ? "failures" : "results";
  const visibleRows = active === "results" || active === "failures" ? rows.slice(0, shown) : [];
  const rememberedId = firstOpen[tabKey];
  const openId = visibleRows.some(({ item }) => item.id === rememberedId) ? rememberedId : visibleRows[0]?.item.id;
  useEffect(() => {
    if (openId !== undefined && openId !== rememberedId) {
      setFirstOpen((current) => ({ ...current, [tabKey]: openId }));
    }
  }, [tabKey, openId, rememberedId]);
  if (active === undefined) return null;
  const listed = active === "entries" ? (items?.length ?? 0) : rows.length;
  const groups = groupResultsByEntry(
    visibleRows.map((result) => ({ ...result, entryId: result.item.id, title: result.item.title, sourceSlug: result.item.slug })),
  );
  return (
    <JobDetailTabs
      tabs={tabs}
      active={active}
      onChange={(value) => {
        setChosen(value);
        setShown(ROWS_PER_STEP);
      }}
    >
      <div style={stackStyle}>
        {active === "entries" ? (
          <ul style={listStyle}>
            {(items ?? []).slice(0, shown).map((item) => (
              <EntryItem key={item.id} collection={collection} entry={{ ...item, locale: null }} />
            ))}
          </ul>
        ) : (
          <ul style={listStyle}>
            {groups.map(({ entryId, title, sourceSlug, rows: groupRows }) => (
              <ResultGroup
                key={entryId}
                title={title}
                sourceSlug={sourceSlug}
                countLabel={`${plural(groupRows.length, active === "failures" ? "failure" : "result")}${listed > shown ? " shown" : ""}`}
                open={entryId === openId}
              >
                {groupRows.map((result) => {
                  const key = batchJobKey(result);
                  return (
                    <ResultItem
                      key={key}
                      row={{ ...result, locale: result.target.locale }}
                      sourceId={entryId}
                      collection={collection}
                      urlContext={urlContext}
                      pick={
                        picking === undefined || !canRetryResult(result)
                          ? undefined
                          : {
                              checked: picking.picked.has(key),
                              toggle: (checked) => picking.toggle(key, checked),
                              retry: () => picking.retryOne(key),
                            }
                      }
                    />
                  );
                })}
              </ResultGroup>
            ))}
          </ul>
        )}
        {listed <= shown ? null : (
          <div style={rowStyle}>
            <Button size="sm" variant="secondary" onClick={() => setShown((current) => current + ROWS_PER_STEP)}>
              Show more
            </Button>
            <small style={mutedStyle}>
              Showing {shown.toLocaleString()} of {listed.toLocaleString()}
            </small>
          </div>
        )}
      </div>
    </JobDetailTabs>
  );
}

const endBannerStyle: CSSProperties = {
  alignItems: "center",
  border: "1px solid",
  borderRadius: 10,
  display: "flex",
  gap: 12,
  padding: "12px 16px",
};
const runBodyStyle: CSSProperties = { ...stackStyle, padding: "0 16px 16px" };
