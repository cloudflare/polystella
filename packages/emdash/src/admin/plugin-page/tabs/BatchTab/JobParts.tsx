import { Link } from "@emdash-cms/admin";
import { Button, Checkbox } from "@cloudflare/kumo";
import type { CSSProperties, ReactNode } from "react";

import type { BatchJobOutcome, BatchJobSettings, BatchTranslationLink, TranslationUsage } from "../../../../contracts.js";
import { jobSettingsSummary } from "../../../components/JobSettings/JobSettings.js";
import { NewWindowIcon } from "../../../components/NewWindowLink/NewWindowLink.js";
import { TextTooltip, UsageTooltip } from "../../../components/PageHeader/PageHeader.js";
import { mutedStyle, rowStyle } from "../../../styles.js";
import { localeLabel, plural } from "../../../utils.js";
import { TranslationLinks } from "./BatchResults.js";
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

/** One result: outcome, locale, and links; `pick` adds a checkbox and a Retry button. */
export function ResultItem({
  row,
  sourceId,
  collection,
  urlContext,
  showTitle,
  pick,
}: {
  row: ResultItemRow;
  /** The source entry, linked when the row has no translation. */
  sourceId: string;
  collection: string;
  urlContext: PublicUrlContext | undefined;
  showTitle: boolean;
  pick?: { checked: boolean; toggle(checked: boolean): void; retry(): void } | undefined;
}): ReactNode {
  const label = `${row.title}, ${localeLabel(row.locale)}`;
  return (
    <li style={{ display: "grid", gap: 2 }}>
      <div style={{ ...rowStyle, gap: 8 }}>
        {pick === undefined ? null : (
          <Checkbox aria-label={`Select ${label} to retry`} checked={pick.checked} onCheckedChange={(checked) => pick.toggle(checked)} />
        )}
        <OutcomeBadge outcome={row.outcome} />
        <span>{localeLabel(row.locale)}</span>
        {showTitle ? <small style={mutedStyle}>{row.title}</small> : null}
        {pick === undefined ? null : (
          <Button size="sm" variant="ghost" aria-label={`Retry ${label}`} onClick={pick.retry}>
            Retry
          </Button>
        )}
      </div>
      {row.message === null ? null : <small style={mutedStyle}>{row.message}</small>}
      {row.translation === null ? (
        <Link
          to="/content/$collection/$id"
          params={{ collection, id: sourceId }}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Edit source entry ${row.title}`}
        >
          Edit source
          <NewWindowIcon />
        </Link>
      ) : (
        <TranslationLinks collection={collection} translation={row.translation} urlContext={urlContext} label={label} />
      )}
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
    <li>
      {entry.deleted === true ? (
        <span style={mutedStyle}>{entry.title} (deleted)</span>
      ) : (
        <span style={{ ...rowStyle, gap: 8 }}>
          <Link
            to="/content/$collection/$id"
            params={{ collection, id: entry.id }}
            search={entry.locale === null ? {} : { locale: entry.locale }}
            target="_blank"
            rel="noopener noreferrer"
          >
            {entry.title}
            <NewWindowIcon />
          </Link>
          {entry.slug === null || entry.slug === entry.title ? null : <code style={mutedStyle}>{entry.slug}</code>}
        </span>
      )}
    </li>
  );
}

export function startedAt(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export const listStyle: CSSProperties = { display: "grid", listStyle: "none", margin: 0, padding: 0 };
export const jobHeaderStyle: CSSProperties = {
  alignItems: "center",
  display: "grid",
  gap: 10,
  gridTemplateColumns: "auto minmax(0, 1fr) auto",
  padding: 16,
};
