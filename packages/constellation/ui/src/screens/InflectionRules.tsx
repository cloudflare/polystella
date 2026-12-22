import { Badge, Button, InputArea, Select, Switch } from "@cloudflare/kumo";
import { useState } from "react";
import { entityRef, languageOf } from "../../../src/index.js";
import { languageName } from "../describe";
import { builtInRules, inflectionEntity, inflectionLanguages, parseSuffixes, parseWords, suffixText, wordsText } from "../inflections";
import { useStore } from "../state";
import { Card, SectionHeader } from "../ui";

export function InflectionRules() {
  const { draft } = useStore();
  const languages = inflectionLanguages(draft);
  const [chosen, setChosen] = useState<string | null>(null);
  const language = chosen !== null && languages.includes(chosen) ? chosen : languages[0];
  if (language === undefined)
    return (
      <Card>
        <SectionHeader title="Inflection rules" sub="Add a project with locales first: rules are kept for the languages projects use." />
      </Card>
    );
  const saved = draft.inflections.find((r) => r.language === language);
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <SectionHeader
          title="Inflection rules"
          sub="Which forms count as the same word for entries with Match other forms on. Rules belong to a language, so pt covers pt-BR and pt-PT, and they apply in every project."
          actions={
            <Select
              aria-label="Language"
              size="sm"
              className="w-48"
              items={Object.fromEntries(languages.map((l) => [l, languageName(l)]))}
              value={language}
              onValueChange={(v) => v && setChosen(v)}
            />
          }
        />
        <UsedBy language={language} />
      </Card>
      {/* Keyed by what's saved, so a discarded or published draft resets the form. */}
      <RulesEditor key={`${language}:${JSON.stringify(saved ?? null)}`} language={language} />
    </div>
  );
}

function UsedBy({ language }: { language: string }) {
  const { draft } = useStore();
  const projects = Object.values(draft.projects);
  const targets = [...new Set(projects.flatMap((p) => p.locales).filter((l) => languageOf(l) === language))].sort();
  const sources = projects.filter((p) => languageOf(p.sourceLocale) === language).map((p) => p.name);
  const parts = [
    targets.length > 0 ? `Checks translations into ${targets.join(", ")}.` : "",
    sources.length > 0 ? `Finds entries in the source text of ${sources.join(", ")}.` : "",
  ].filter(Boolean);
  return <p className="mt-2 text-sm text-kumo-subtle">{parts.join(" ") || "No project uses this language yet."}</p>;
}

/** One list's text and whether it replaces PolyStella's built-in list. Hidden text is kept, so switching back restores it. */
interface ListState {
  own: boolean;
  text: string;
}

function RulesEditor({ language }: { language: string }) {
  const { draft, save, remove } = useStore();
  const saved = draft.inflections.find((r) => r.language === language);
  const builtIn = builtInRules(language);
  const initial = {
    suffixes: { own: saved?.suffixes !== undefined, text: suffixText(saved?.suffixes ?? builtIn.suffixes ?? []) },
    words: { own: saved?.words !== undefined, text: wordsText(saved?.words ?? builtIn.words ?? []) },
  };
  const [suffixes, setSuffixes] = useState<ListState>(initial.suffixes);
  const [words, setWords] = useState<ListState>(initial.words);
  const [busy, setBusy] = useState(false);

  // Without a built-in list, an empty one means the same as none.
  const used = (list: ListState, hasBuiltIn: boolean) => (hasBuiltIn ? list.own : list.text.trim() !== "");
  const parsedSuffixes = parseSuffixes(suffixes.text);
  const suffixError = used(suffixes, builtIn.suffixes !== undefined) && "error" in parsedSuffixes ? parsedSuffixes.error : undefined;
  const entity = inflectionEntity(
    language,
    used(suffixes, builtIn.suffixes !== undefined) && "value" in parsedSuffixes ? parsedSuffixes.value : undefined,
    used(words, builtIn.words !== undefined) ? parseWords(words.text) : undefined,
  );
  const error = suffixError ?? ("error" in entity ? entity.error : undefined);
  const dirty = JSON.stringify([suffixes, words]) !== JSON.stringify([initial.suffixes, initial.words]);

  const onSave = async () => {
    if (!("value" in entity)) return;
    setBusy(true);
    if (entity.value) await save({ kind: "inflection", value: entity.value });
    else if (saved) await remove(entityRef({ kind: "inflection", value: saved }));
    setBusy(false);
  };

  return (
    <Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <RuleList
          title="Suffix rules"
          help="A word ending and what replaces it, one per line: “y → ies” lets “policy” match “policies”. Leave the ending out to add letters: “→ s”."
          builtIn={builtIn.suffixes === undefined ? undefined : suffixText(builtIn.suffixes)}
          state={suffixes}
          onChange={setSuffixes}
          placeholder={"→ s\nz → ces"}
        />
        <RuleList
          title="Whole-word rules"
          help="Forms of one word, one word per line, separated by commas: “child, children”. They match whole words only, so “human” stays apart from “man”."
          builtIn={builtIn.words === undefined ? undefined : wordsText(builtIn.words)}
          state={words}
          onChange={setWords}
          placeholder={"child, children\nir, vá"}
        />
      </div>
      {error ? <p className="mt-3 text-sm text-kumo-danger">{error}</p> : null}
      <div className="mt-3 flex items-center justify-end gap-2">
        {saved ? <Badge variant="neutral">Saved for {languageName(language)}</Badge> : null}
        <Button
          size="sm"
          variant="ghost"
          disabled={!dirty}
          onClick={() => {
            setSuffixes(initial.suffixes);
            setWords(initial.words);
          }}
        >
          Reset
        </Button>
        <Button size="sm" variant="primary" disabled={!dirty || error !== undefined || busy} loading={busy} onClick={onSave}>
          Save to draft
        </Button>
      </div>
    </Card>
  );
}

function RuleList({
  title,
  help,
  builtIn,
  state,
  onChange,
  placeholder,
}: {
  title: string;
  help: string;
  /** PolyStella's built-in list as text, when it has one for this language. */
  builtIn: string | undefined;
  state: ListState;
  onChange: (state: ListState) => void;
  placeholder: string;
}) {
  const usesBuiltIn = builtIn !== undefined && !state.own;
  return (
    <div className="flex flex-col gap-2">
      <div className="font-medium">{title}</div>
      <p className="text-sm text-kumo-subtle">{help}</p>
      {builtIn !== undefined ? (
        <label className="flex items-center gap-2 text-sm">
          <Switch size="sm" checked={usesBuiltIn} onCheckedChange={(on) => onChange({ ...state, own: !on })} />
          Use PolyStella's built-in {title.toLowerCase()}
        </label>
      ) : null}
      {usesBuiltIn ? (
        <pre className="min-h-24 rounded-lg bg-kumo-recessed p-3 font-mono text-sm whitespace-pre-wrap">{builtIn || "None"}</pre>
      ) : (
        <>
          <p className="text-xs text-kumo-subtle">
            {builtIn !== undefined
              ? "This list replaces PolyStella's built-in one."
              : `PolyStella has no built-in ${title.toLowerCase()} for this language, so an empty list means none.`}
          </p>
          <InputArea
            aria-label={title}
            className="w-full font-mono text-sm"
            rows={8}
            value={state.text}
            placeholder={placeholder}
            onValueChange={(text) => onChange({ ...state, text })}
          />
        </>
      )}
    </div>
  );
}
