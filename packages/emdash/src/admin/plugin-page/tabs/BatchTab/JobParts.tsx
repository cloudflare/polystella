import { Link } from "@emdash-cms/admin";
import { Button, Checkbox } from "@cloudflare/kumo";
import { Tabs } from "@cloudflare/kumo/primitives/tabs";
import type { CSSProperties, ReactNode } from "react";

import type { BatchJobOutcome, BatchJobSettings, BatchTranslationLink, TranslationUsage } from "../../../../contracts.js";
import { jobSettingsSummary } from "../../../components/JobSettings/JobSettings.js";
import { NewWindowIcon } from "../../../components/NewWindowLink/NewWindowLink.js";
import { TextTooltip, UsageTooltip } from "../../../components/PageHeader/PageHeader.js";
import { mutedStyle, rowStyle, stackStyle } from "../../../styles.js";
import { localeLabel, plural } from "../../../utils.js";
import { jobLinkClass, TranslationLinks } from "./BatchResults.js";
import type { PublicUrlContext } from "./helpers.js";
import { OutcomeBadge, OutcomeBar } from "./Outcome.js";

const MAX_LISTED_LOCALES = 3;

/** The short info line under a job's title: locales, entries, how it saves, and its run settings. */
export function JobMeta({
  locales,
  entries,
  publish,
  updateExisting,
  retry = null,
  settings,
}: {
  /** Already labelled, such as "French (fr-fr)". */
  locales: readonly string[];
  entries: string;
  publish: boolean;
  updateExisting: boolean;
  retry?: string | null | undefined;
  settings: BatchJobSettings | null;
}): ReactNode {
  const localeNames = locales.join(", ");
  const settingsSummary = jobSettingsSummary(settings);
  return (
    <small style={{ ...mutedStyle, ...rowStyle, columnGap: 6, rowGap: 2 }}>
      {/* Each separator sits inside the item before it, so a wrapped line never starts with one. */}
      {[
        locales.length > MAX_LISTED_LOCALES ? (
          <TextTooltip content={localeNames} label={`${plural(locales.length, "locale")}: ${localeNames}`}>
            {plural(locales.length, "locale")}
          </TextTooltip>
        ) : (
          localeNames
        ),
        entries,
        <TextTooltip
          content={publish ? "Each translation is published as soon as it's saved." : "Translations are saved as drafts to review."}
        >
          {publish ? "Publishing" : "Drafts"}
        </TextTooltip>,
        updateExisting ? (
          <TextTooltip content="Existing translations are translated again. Ones edited while the job runs are skipped.">
            Updating existing
          </TextTooltip>
        ) : null,
        retry,
        settingsSummary === null ? null : (
          <TextTooltip content={settings?.instructions ? `${settingsSummary}: ${settings.instructions}` : settingsSummary}>
            Run settings
          </TextTooltip>
        ),
      ]
        .filter((item) => item !== null)
        .map((item, index, items) => (
          <span key={index}>
            {item}
            {index < items.length - 1 ? <span aria-hidden="true"> ·</span> : null}
          </span>
        ))}
    </small>
  );
}

/** The outcome bar and `done/total`, with token usage on hover. */
export function JobProgress({
  counts,
  done,
  total,
  usage,
  more = false,
}: {
  counts: Readonly<Record<BatchJobOutcome, number>>;
  done: number;
  total: number;
  usage: TranslationUsage | undefined;
  /** The total can still grow. */
  more?: boolean | undefined;
}): ReactNode {
  return (
    <div style={{ display: "grid", gap: 4, justifyItems: "end" }}>
      <OutcomeBar counts={counts} total={total} width={72} />
      <small style={mutedStyle}>
        <UsageTooltip usage={usage}>{`${done}/${total}${more ? "+" : ""}`}</UsageTooltip>
      </small>
    </div>
  );
}

export interface ResultItemRow {
  title: string;
  locale: string;
  outcome: BatchJobOutcome;
  message: string | null;
  translation: BatchTranslationLink | null;
}

/** Collapsible group for one source entry's locale results. */
export function ResultGroup({
  title,
  sourceSlug,
  countLabel,
  open,
  children,
}: {
  title: string;
  sourceSlug: string | null;
  countLabel: string;
  open: boolean;
  children: ReactNode;
}): ReactNode {
  return (
    <li style={entryGroupStyle}>
      <details open={open}>
        <summary style={entrySummaryStyle}>
          <strong>{title}</strong> <small style={mutedStyle}>· {countLabel}</small>
          {sourceSlug === null || sourceSlug === title ? null : (
            // Aligns under the title past the disclosure triangle.
            <small style={{ ...mutedStyle, display: "block", marginInlineStart: 16 }}>
              <code>{sourceSlug}</code>
            </small>
          )}
        </summary>
        <ul style={{ ...listStyle, paddingInline: 10 }}>{children}</ul>
      </details>
    </li>
  );
}

/** One result: outcome, locale, and links; `pick` adds a checkbox and a Retry button. */
export function ResultItem({
  row,
  sourceId,
  collection,
  urlContext,
  pick,
}: {
  row: ResultItemRow;
  /** The source entry, linked when the row has no translation. */
  sourceId: string;
  collection: string;
  urlContext: PublicUrlContext | undefined;
  pick?: { checked: boolean; toggle(checked: boolean): void; retry(): void } | undefined;
}): ReactNode {
  const label = `${row.title}, ${localeLabel(row.locale)}`;
  return (
    <li
      style={{
        ...detailRowStyle,
        display: "grid",
        gridTemplateColumns: pick === undefined ? "minmax(0, 1fr)" : "auto minmax(0, 1fr)",
        gap: 8,
      }}
    >
      {pick === undefined ? null : (
        <Checkbox aria-label={`Select ${label} to retry`} checked={pick.checked} onCheckedChange={(checked) => pick.toggle(checked)} />
      )}
      <details>
        <summary style={{ cursor: "pointer", paddingBlock: 4, overflowWrap: "anywhere" }}>
          <strong>{localeLabel(row.locale)}</strong> <OutcomeBadge outcome={row.outcome} />
        </summary>
        <div style={resultBodyStyle}>
          {row.message === null ? null : <small style={mutedStyle}>{row.message}</small>}
          {row.translation === null ? (
            <div style={rowStyle}>
              <Link
                className={jobLinkClass}
                to="/content/$collection/$id"
                params={{ collection, id: sourceId }}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Edit source entry ${row.title}`}
              >
                Edit source
                <NewWindowIcon />
              </Link>
            </div>
          ) : (
            <TranslationLinks collection={collection} translation={row.translation} urlContext={urlContext} label={label} />
          )}
          {pick === undefined ? null : (
            <div>
              <Button size="sm" variant="ghost" aria-label={`Retry ${label}`} onClick={pick.retry}>
                Retry
              </Button>
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

/** A source entry with its slug, opening in the editor in a new tab. */
export function EntryItem({
  collection,
  entry,
}: {
  collection: string;
  entry: { id: string; title: string; slug: string | null; locale: string | null; deleted?: boolean | undefined };
}): ReactNode {
  return (
    <li style={{ ...detailRowStyle, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        {entry.title}
        {entry.deleted === true ? <small style={mutedStyle}> (deleted)</small> : null}
        {entry.slug === null || entry.slug === entry.title || entry.deleted === true ? null : (
          <small style={{ ...mutedStyle, display: "block" }}>
            <code>{entry.slug}</code>
          </small>
        )}
      </span>
      {entry.deleted === true ? null : (
        <Link
          className={jobLinkClass}
          to="/content/$collection/$id"
          params={{ collection, id: entry.id }}
          search={entry.locale === null ? {} : { locale: entry.locale }}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Edit source entry ${entry.title}`}
        >
          Edit
          <NewWindowIcon />
        </Link>
      )}
    </li>
  );
}

export function startedAt(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export type DetailTab = "entries" | "results" | "failures";

export function JobDetailTabs({
  tabs,
  active,
  onChange,
  children,
}: {
  tabs: readonly { value: DetailTab; label: string }[];
  active: DetailTab;
  onChange(value: DetailTab): void;
  children: ReactNode;
}): ReactNode {
  return (
    <Tabs.Root
      value={active}
      style={{ ...stackStyle, minWidth: 0 }}
      onValueChange={(value) => {
        if (value === "entries" || value === "results" || value === "failures") onChange(value);
      }}
    >
      <Tabs.List aria-label="Batch job details" style={{ ...rowStyle, rowGap: 0, borderBottom: detailRowStyle.borderBottom }}>
        {tabs.map(({ value, label }) => (
          <Tabs.Tab
            key={value}
            value={value}
            style={{
              background: "transparent",
              borderInline: 0,
              borderTop: 0,
              cursor: "pointer",
              fontFamily: "inherit",
              fontSize: "inherit",
              marginBottom: -1,
              outlineOffset: -3,
              padding: "8px 6px",
              borderBottom: `2px solid ${value === active ? "var(--color-kumo-brand, #0069ff)" : "transparent"}`,
              color: value === active ? "inherit" : "var(--text-color-kumo-subtle, #626a72)",
              fontWeight: value === active ? 600 : undefined,
            }}
          >
            {label}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {tabs.map(({ value }) => (
        <Tabs.Panel key={value} value={value}>
          {value === active ? children : null}
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  );
}

const entryGroupStyle: CSSProperties = {
  border: "1px solid var(--color-kumo-line, #ececef)",
  borderRadius: 6,
  marginBottom: 8,
};
const entrySummaryStyle: CSSProperties = {
  background: "var(--color-kumo-tint, #f7f7f8)",
  borderRadius: 5,
  cursor: "pointer",
  overflowWrap: "anywhere",
  padding: "8px 10px",
};
const detailRowStyle: CSSProperties = { borderBottom: "1px solid var(--color-kumo-line, #ececef)", padding: "8px 4px" };
const resultBodyStyle: CSSProperties = {
  ...stackStyle,
  gap: 8,
  padding: "8px 10px",
  marginTop: 4,
  background: "var(--color-kumo-tint, rgba(127, 127, 127, .08))",
  borderRadius: 6,
  overflowWrap: "anywhere",
};

export const listStyle: CSSProperties = { display: "grid", listStyle: "none", margin: 0, padding: 0 };
export const jobHeaderStyle: CSSProperties = {
  alignItems: "center",
  display: "grid",
  gap: 10,
  gridTemplateColumns: "auto minmax(0, 1fr) auto",
  padding: 16,
};
