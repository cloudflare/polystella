import { Button, Dialog } from "@cloudflare/kumo";
import { InfoIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { type ReactNode, useMemo, useState } from "react";
import type { Change, DeletionImpact, Project } from "../../src/index.js";
import { type ImpactLine, impactLines, proposedRemoval, removalTitle, whoCanPublish } from "./impact";
import { Expander } from "./SourceSummary";
import { useStore } from "./state";

const TONE: Record<ImpactLine["tone"], string> = {
  danger: "text-kumo-danger",
  warning: "text-kumo-warning",
  neutral: "text-kumo-subtle",
};

/** What publishing `changes` removes: counts first, names behind an expander, then who may publish it. */
export function RemovalImpact({ changes, impact }: { changes: Change[]; impact: DeletionImpact }) {
  const { server } = useStore();
  const lines = useMemo(() => impactLines(server, changes, impact), [server, changes, impact]);
  const who = whoCanPublish(server, changes, impact);
  return (
    <div className="flex flex-col gap-1.5">
      {lines.map((l) => (
        <div key={l.text} className="flex items-start gap-2 text-sm">
          {l.tone === "neutral" ? (
            <InfoIcon size={16} className={`mt-0.5 shrink-0 ${TONE[l.tone]}`} />
          ) : (
            <WarningCircleIcon size={16} weight="fill" className={`mt-0.5 shrink-0 ${TONE[l.tone]}`} />
          )}
          <div className="min-w-0">
            {l.text}
            {l.items.length > 0 ? (
              <Expander label={`Show ${l.items.length + l.more === 1 ? "it" : "them"}`}>
                <ul className="list-disc pl-5 text-xs text-kumo-subtle">
                  {l.items.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                  {l.more > 0 ? <li>and {l.more} more</li> : null}
                </ul>
              </Expander>
            ) : null}
          </div>
        </div>
      ))}
      <p className="text-xs text-kumo-subtle">
        {who.length > 0 ? `Who can publish this: ${who.join(", ")}.` : "Only an admin can publish this."}
      </p>
    </div>
  );
}

/**
 * Saves project `id` as `next` (null deletes it) to the draft. When publishing that would remove anything published,
 * it first shows what in `dialog`, and saves once confirmed.
 */
export function useSaveProject(id: string): { saveProject: (next: Project | null) => Promise<boolean>; dialog: ReactNode } {
  const { server, save, remove } = useStore();
  const [asking, setAsking] = useState<{ next: Project | null; change: Change; impact: DeletionImpact } | null>(null);
  const commit = (next: Project | null) => (next ? save({ kind: "project", value: next }) : remove(`project:${id}`));
  const saveProject = async (next: Project | null) => {
    const proposal = proposedRemoval(server, id, next);
    if (!proposal) return commit(next);
    setAsking({ next, ...proposal });
    return false;
  };
  const dialog = (
    <Dialog.Root open={asking !== null} onOpenChange={(open) => !open && setAsking(null)}>
      <Dialog className="max-h-[90vh] overflow-y-auto p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold">
          {asking ? `${removalTitle(server.workspace, asking.impact.removed)}?` : ""}
        </Dialog.Title>
        <Dialog.Description className="mt-2 mb-3 text-sm text-kumo-subtle">
          This goes into the draft. Nothing is removed until it's published, and publishing it does this:
        </Dialog.Description>
        {asking ? <RemovalImpact changes={[asking.change]} impact={asking.impact} /> : null}
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button
            variant="destructive"
            onClick={() => {
              const confirmed = asking;
              setAsking(null);
              if (confirmed) void commit(confirmed.next);
            }}
          >
            Save to draft
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
  return { saveProject, dialog };
}
