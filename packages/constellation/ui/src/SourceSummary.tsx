import { Badge, Collapsible } from "@cloudflare/kumo";
import type { ReactNode } from "react";
import { glossaryDiff } from "./describe";
import type { PublishSummary, SourceRow } from "./summary";
import { Diff, plural } from "./ui";

function outcome(row: SourceRow): string {
  if (row.deleted) return "Deleted, with its entries";
  const locales = row.diffs.map((d) => d.locale);
  if (row.release) {
    const what = row.release.locales.length === 0 ? "README only" : `${row.release.locales.join(", ")} change`;
    return `Gets release ${row.release.number}: ${what}`;
  }
  return locales.length === 0 ? "Unchanged" : `${locales.join(", ")} change`;
}

/** Leads publish and approval screens: one line per content source, with its entry changes behind an expander. */
export function SourceSummary({ summary, open = false }: { summary: PublishSummary; open?: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      {summary.rows.map((row) => {
        const entries = row.diffs.reduce((n, d) => n + d.added.length + d.removed.length, 0);
        return (
          <div key={`${row.project}:${row.source}`} className="border-t border-kumo-hairline py-1.5 text-sm first:border-t-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">{row.name}</span>
              {row.deleted ? <Badge variant="warning">Deleted</Badge> : null}
              <span className="text-kumo-subtle">{outcome(row)}</span>
            </div>
            {entries > 0 ? (
              <Expander label={`Show ${plural(entries, "entry change")}`} defaultOpen={open}>
                {row.diffs.map((d) => (
                  <div key={d.locale} className="mt-2">
                    <p className="text-xs font-semibold text-kumo-subtle">{d.locale}</p>
                    <Diff lines={glossaryDiff(d)} />
                  </div>
                ))}
              </Expander>
            ) : null}
          </div>
        );
      })}
      {summary.rows.length === 0 && summary.unchanged.length === 0 ? <p className="text-sm text-kumo-subtle">Nothing to publish.</p> : null}
      {summary.unchanged.length > 0 ? <p className="pt-1 text-xs text-kumo-subtle">Unchanged: {summary.unchanged.join(", ")}</p> : null}
    </div>
  );
}

export function Expander({ label, defaultOpen = false, children }: { label: string; defaultOpen?: boolean; children: ReactNode }) {
  return (
    <Collapsible.Root defaultOpen={defaultOpen}>
      <Collapsible.DefaultTrigger className="mt-1 text-xs">{label}</Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel>{children}</Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}
