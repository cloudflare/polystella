import { Banner, Button, Loader } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { scopeKey } from "../../src/index.js";
import { type Glossary, GlossaryContext, StoreContext, partStatus, useLayers, useStore } from "./state";
import type { Problem } from "./sync";
import { Card } from "./ui";

/** Loading that takes no longer than this isn't worth a word. */
const PATIENCE_MS = 200;

/** Puts focus on the heading of `area`, for when the button that had it is gone. */
export function focusHeading(area: HTMLElement | null): void {
  const heading = area?.querySelector<HTMLElement>("h2");
  heading?.setAttribute("tabindex", "-1");
  heading?.focus();
}

/** Text only screen readers get, read out when it changes. Always on the page, or they miss the first change. */
export function Announcement({ children }: { children: string }) {
  return (
    <p role="status" className="sr-only">
      {children}
    </p>
  );
}

/** What's on screen could be out of date: a change went through, but loading again after it failed. In view wherever the page is scrolled. */
export function MaybeOutOfDate({ name, onRetry }: { name: string; onRetry: () => void }) {
  return (
    <div className="sticky top-2 z-10 rounded-lg bg-kumo-base">
      <Banner
        variant="alert"
        role="alert"
        icon={<WarningCircleIcon />}
        title="This may be out of date"
        description={`Your change went through, but ${name} couldn't be loaded again.`}
        action={
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    </div>
  );
}

function CouldNotLoad({ name, problem, onRetry }: { name: string; problem: Problem; onRetry: () => void }) {
  return (
    <Banner
      variant="error"
      role="alert"
      icon={<WarningCircleIcon />}
      title={`Couldn't load ${name}`}
      description={problem.message}
      action={
        problem.status === 401 ? (
          <Button size="sm" onClick={() => location.reload()}>
            Sign in
          </Button>
        ) : (
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    />
  );
}

/** Whether loading `name` has taken longer than people notice. */
function useSlow(name: string | null): boolean {
  const [slow, setSlow] = useState<string | null>(null);
  useEffect(() => {
    if (name === null) return setSlow(null);
    const timer = setTimeout(() => setSlow(name), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [name]);
  return name !== null && slow === name;
}

/** Shows `children`, which read the open glossary with `useGlossary`, once it's loaded. */
export function GlossaryArea({ children }: { children: ReactNode }) {
  const store = useStore();
  const { screen, view, retry } = store;
  const { ready, problem } = partStatus(screen, view);
  const glossary = useLayers([view]);
  const name = store.label(view);
  const slow = useSlow(ready || problem ? null : scopeKey(view));
  const area = useRef<HTMLDivElement>(null);
  const [announced, setAnnounced] = useState("");
  useEffect(() => {
    if (slow) setAnnounced(`Loading ${name}`);
    else if (ready) setAnnounced((said) => (said === `Loading ${name}` ? `${name} loaded` : ""));
    else if (problem) setAnnounced("");
  }, [slow, ready, problem, name]);

  const retried = useRef(false);
  const tryAgain = () => {
    retried.current = true;
    retry();
  };
  useEffect(() => {
    if (!retried.current || !(ready || problem)) return;
    retried.current = false;
    if (problem) area.current?.querySelector<HTMLElement>("[role=alert] button")?.focus();
    else focusHeading(area.current);
  }, [ready, problem]);

  // While another glossary loads, the screen stays as it was, out of sight, so what someone searched for is still there after.
  const last = useRef<{ store: typeof store; glossary: Glossary } | null>(null);
  if (ready) last.current = { store, glossary };
  const shown = last.current;

  return (
    <div ref={area} className="flex flex-col gap-3">
      <Announcement>{announced}</Announcement>
      {ready && problem ? <MaybeOutOfDate name={name} onRetry={tryAgain} /> : null}
      {!ready && problem ? <CouldNotLoad name={name} problem={problem} onRetry={tryAgain} /> : null}
      {slow ? (
        <Card className="grid min-h-64 place-items-center">
          <span className="flex items-center gap-2.5 text-kumo-subtle">
            <Loader size={14} /> Loading {name}…
          </span>
        </Card>
      ) : null}
      {shown ? (
        <div hidden={!ready}>
          <StoreContext value={shown.store}>
            <GlossaryContext value={shown.glossary}>{children}</GlossaryContext>
          </StoreContext>
        </div>
      ) : null}
    </div>
  );
}
