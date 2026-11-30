import { fetchManifest, getPreviewUrl, Link } from "@emdash-cms/admin";
import { Button, buttonVariants } from "@cloudflare/kumo";
import { useEffect, useState, type ReactNode } from "react";

import type { BatchTranslationLink } from "../../../../contracts.js";
import { rowStyle } from "../../../styles.js";
import { NewWindowIcon } from "../../../components/NewWindowLink/NewWindowLink.js";
import { publicContentUrl, type PublicUrlContext } from "./helpers.js";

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

export const jobLinkClass = buttonVariants({ size: "sm", variant: "secondary" });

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
        className={jobLinkClass}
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
        <a className={jobLinkClass} href={liveUrl} target="_blank" rel="noopener noreferrer" aria-label={`View live: ${label}`}>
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
