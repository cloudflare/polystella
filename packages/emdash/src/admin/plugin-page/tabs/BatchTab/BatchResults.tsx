import { fetchManifest, getPreviewUrl, Link } from "@emdash-cms/admin";
import { Button, Checkbox, Table } from "@cloudflare/kumo";
import { useEffect, useState, type ReactNode } from "react";

import type { BatchJobOutcome, BatchTranslationLink } from "../../../../contracts.js";
import { mutedStyle, rowStyle, stackStyle } from "../../../styles.js";
import { localeLabel } from "../../../utils.js";
import { NewWindowIcon } from "../../../components/NewWindowLink/NewWindowLink.js";
import { canRetryResult, publicContentUrl, type PublicUrlContext } from "./helpers.js";
import { OutcomeBadge, visuallyHiddenStyle } from "./Outcome.js";

const ROWS_PER_STEP = 100;

export interface BatchResultRow {
  key: string;
  title: string;
  locale: string;
  outcome: BatchJobOutcome;
  message: string | null;
  translation: BatchTranslationLink | null;
}

/** Public-URL settings per collection from EmDash's admin manifest; empty until it loads or if it fails. */
export function usePublicUrlContexts(): Record<string, PublicUrlContext> {
  const [contexts, setContexts] = useState<Record<string, PublicUrlContext>>({});
  useEffect(() => {
    let active = true;
    fetchManifest()
      .then((manifest) => {
        if (!active) return;
        setContexts(
          Object.fromEntries(
            Object.entries(manifest.collections).map(([slug, info]) => [slug, { urlPattern: info.urlPattern, i18n: manifest.i18n }]),
          ),
        );
      })
      // Without the manifest, rows still get Edit and Preview links; only View live needs it.
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return contexts;
}

/** Rows picked for a retry, by `key`, and how to change the pick. */
export interface BatchResultPicking {
  picked: ReadonlySet<string>;
  toggle(key: string, checked: boolean): void;
  retryOne(key: string): void;
}

export function BatchResultsTable({
  collection,
  rows,
  urlContext,
  picking,
}: {
  collection: string;
  rows: readonly BatchResultRow[];
  urlContext: PublicUrlContext | undefined;
  /** Set when failed and written rows can be picked for a retry. */
  picking?: BatchResultPicking | undefined;
}): ReactNode {
  const [shown, setShown] = useState(ROWS_PER_STEP);
  return (
    <div style={stackStyle}>
      <div style={{ overflowX: "auto" }}>
        <Table layout="fixed" style={{ minWidth: 720 }}>
          <Table.Header>
            <Table.Row>
              {picking === undefined ? null : (
                <Table.Head style={{ width: 44 }}>
                  <span style={visuallyHiddenStyle}>Retry</span>
                </Table.Head>
              )}
              <Table.Head style={{ width: "35%" }}>Entry</Table.Head>
              <Table.Head style={{ width: "15%" }}>Locale</Table.Head>
              <Table.Head style={{ width: "15%" }}>Result</Table.Head>
              <Table.Head>Details</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.slice(0, shown).map((row) => (
              <Table.Row key={row.key}>
                {picking === undefined ? null : (
                  <Table.Cell>
                    {canRetryResult(row) ? (
                      <Checkbox
                        aria-label={`Select ${row.title}, ${localeLabel(row.locale)} to retry`}
                        checked={picking.picked.has(row.key)}
                        onCheckedChange={(checked) => picking.toggle(row.key, checked)}
                      />
                    ) : null}
                  </Table.Cell>
                )}
                <Table.Cell>{row.title}</Table.Cell>
                <Table.Cell>{localeLabel(row.locale)}</Table.Cell>
                <Table.Cell>
                  <OutcomeBadge outcome={row.outcome} />
                </Table.Cell>
                <Table.Cell>
                  <div style={stackStyle}>
                    {row.message === null ? null : <span style={mutedStyle}>{row.message}</span>}
                    {row.translation === null ? null : (
                      <TranslationLinks
                        collection={collection}
                        translation={row.translation}
                        urlContext={urlContext}
                        label={`${row.title}, ${localeLabel(row.locale)}`}
                      />
                    )}
                    {picking !== undefined && canRetryResult(row) ? (
                      <div>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Retry ${row.title}, ${localeLabel(row.locale)}`}
                          onClick={() => picking.retryOne(row.key)}
                        >
                          Retry
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>
      {rows.length <= shown ? null : (
        <div style={rowStyle}>
          <Button size="sm" variant="secondary" onClick={() => setShown((current) => current + ROWS_PER_STEP)}>
            Show more
          </Button>
          <small style={mutedStyle}>
            Showing {shown.toLocaleString()} of {rows.length.toLocaleString()}
          </small>
        </div>
      )}
    </div>
  );
}

// Links open in a new tab so following one never stops a run in this tab.
export function TranslationLinks({
  collection,
  translation,
  urlContext,
  label,
}: {
  collection: string;
  translation: BatchTranslationLink;
  urlContext: PublicUrlContext | undefined;
  /** Entry title and locale, so screen readers can tell the repeated links apart. */
  label: string;
}): ReactNode {
  const liveUrl = translation.published && urlContext !== undefined ? publicContentUrl(translation, urlContext) : null;
  return (
    <div style={rowStyle}>
      <Link
        to="/content/$collection/$id"
        params={{ collection, id: translation.id }}
        search={{ locale: translation.locale }}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Edit ${label}`}
      >
        Edit
        <NewWindowIcon />
      </Link>
      {liveUrl === null ? null : (
        <a href={liveUrl} target="_blank" rel="noopener noreferrer" aria-label={`View live: ${label}`}>
          View live
          <NewWindowIcon />
        </a>
      )}
      {translation.published ? null : (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Preview draft of ${label}`}
          onClick={() => void openPreview(collection, translation, urlContext)}
        >
          Preview draft
          <NewWindowIcon />
        </Button>
      )}
    </div>
  );
}

/** Same as EmDash's editor: a signed preview URL, or the public path when previews aren't configured. */
async function openPreview(collection: string, translation: BatchTranslationLink, urlContext: PublicUrlContext | undefined): Promise<void> {
  const preview = await getPreviewUrl(collection, translation.id);
  const url = preview?.url ?? (urlContext === undefined ? null : publicContentUrl(translation, urlContext));
  if (url !== null) window.open(url, "_blank", "noopener,noreferrer");
}
