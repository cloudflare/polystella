import { Button, Dialog } from "@cloudflare/kumo";
import { InfoIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { type ReactNode, useRef, useState } from "react";
import { type Entity, type Project, projectRemovals } from "../../src/index.js";
import type { RemovalPreview } from "../../src/server/preview.js";
import { Expander } from "./SourceSummary";
import { useStore } from "./state";
import { messageOf } from "./sync";

const TONE: Record<RemovalPreview["lines"][number]["tone"], string> = {
  danger: "text-kumo-danger",
  warning: "text-kumo-warning",
  neutral: "text-kumo-subtle",
};

/** What a publish removes: counts first, names behind an expander, then who may publish it. */
export function RemovalImpact({ removes: { lines, who } }: { removes: RemovalPreview }) {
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
 * it first shows what in `dialog`, and saves once confirmed. `seen` is the project a form was opened with. Resolves true once saved.
 */
export function useSaveProject(id: string): {
  saveProject: (next: Project | null, seen?: Project) => Promise<boolean>;
  dialog: ReactNode;
} {
  const { server, draft, edit, ask, setError } = useStore();
  const [asking, setAsking] = useState<{ removes: RemovalPreview; answer: (confirmed: boolean) => void } | null>(null);
  const checking = useRef(false);
  /** Whether to go on: right away when nothing published goes, otherwise once the person has seen what does. */
  const confirmed = async (next: Project | null): Promise<boolean> => {
    const published = server.workspace.projects[id];
    if (!published || projectRemovals(published, next ?? undefined).length === 0) return true;
    // A second press while the first is still being checked would ask twice.
    if (checking.current) return false;
    checking.current = true;
    try {
      const { removes } = await ask<{ removes: RemovalPreview | null }>("/api/preview", { project: { id, after: next } });
      return !removes || (await new Promise<boolean>((answer) => setAsking({ removes, answer })));
    } catch (e) {
      setError(`Couldn't check what this removes, so nothing was saved: ${messageOf(e)}`);
      return false;
    } finally {
      checking.current = false;
      setAsking(null);
    }
  };
  // `seen` is taken before the question, which can stay open while someone else changes the project.
  const saveProject = async (next: Project | null, seen = draft.projects[id]) => {
    if (!(await confirmed(next))) return false;
    const base: Entity | null = seen ? { kind: "project", value: seen } : null;
    return edit([next ? { after: { kind: "project", value: next }, base } : { ref: `project:${id}`, after: null, base }]);
  };
  const dialog = (
    <Dialog.Root open={asking !== null} onOpenChange={(open) => !open && asking?.answer(false)}>
      <Dialog className="max-h-[90vh] overflow-y-auto p-6" size="lg">
        <Dialog.Title className="text-lg font-semibold">{asking ? `${asking.removes.title}?` : ""}</Dialog.Title>
        <Dialog.Description className="mt-2 mb-3 text-sm text-kumo-subtle">
          This goes into the draft. Nothing is removed until it's published, and publishing it does this:
        </Dialog.Description>
        {asking ? <RemovalImpact removes={asking.removes} /> : null}
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Dialog.Close render={<Button variant="ghost">Cancel</Button>} />
          <Button variant="destructive" onClick={() => asking?.answer(true)}>
            Save to draft
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
  return { saveProject, dialog };
}
