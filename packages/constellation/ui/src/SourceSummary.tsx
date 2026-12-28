import { Badge, Banner, Button, Collapsible, Loader } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { type ReactNode, useRef } from "react";
import { glossaryDiff } from "./describe";
import { type PublishSummary, outcome } from "./summary";
import { Diff, plural } from "./ui";
import type { Preview } from "./usePreview";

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

/**
 * Around everything drawn from `preview`: says when it's still being worked out or failed, and dims an answer that's out of
 * date. Screen readers hear `result` once the answer is there.
 */
export function PreviewArea({ preview, result, children }: { preview: Preview<unknown>; result: string; children: ReactNode }) {
  const area = useRef<HTMLDivElement>(null);
  const { last, waiting, error } = preview;
  return (
    <div ref={area} tabIndex={-1} className="outline-none">
      {/* Outside the busy part, whose messages a screen reader may hold back. */}
      <div role="status" className={waiting && !last ? "" : "sr-only"}>
        {waiting ? (
          <p className="flex items-center gap-2 px-5 py-3 text-sm text-kumo-subtle">
            {last ? null : <Loader size="sm" />} {WORKING_IT_OUT}
          </p>
        ) : error ? null : (
          result
        )}
      </div>
      {error ? (
        <Banner
          className="my-2"
          size="sm"
          variant="error"
          role="alert"
          icon={<WarningCircleIcon />}
          title="Couldn't work out what this does"
          description={error}
          action={
            <Button
              size="sm"
              onClick={() => {
                // This button goes away with the error, and the focus shouldn't go with it.
                area.current?.focus();
                preview.retry();
              }}
            >
              Try again
            </Button>
          }
        />
      ) : null}
      {/* Delayed, so a quick answer doesn't make the screen blink. */}
      <div aria-busy={waiting} className={`transition-opacity ${waiting || error ? "opacity-50 delay-200" : ""}`}>
        {last || !(waiting || error) ? children : null}
      </div>
    </div>
  );
}

export const WORKING_IT_OUT = "Working out what this publishes…";

export function Expander({ label, defaultOpen = false, children }: { label: string; defaultOpen?: boolean; children: ReactNode }) {
  return (
    <Collapsible.Root defaultOpen={defaultOpen}>
      <Collapsible.DefaultTrigger className="mt-1 text-xs">{label}</Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel>{children}</Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}
