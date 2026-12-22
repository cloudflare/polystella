# Constellation contributor guide

Root rules, invariants and the completion contract live in [`AGENTS.md`](../../AGENTS.md); commands in [`CONTRIBUTING.md`](../../CONTRIBUTING.md#commands). This guide only adds what is specific to this package.

## Ownership

- Private (`@cloudflare/polystella-constellation`), standalone apart from Core: it depends on Core's root entrypoint at runtime (matching flags, bundle types, the matcher behind live examples) and never on Astro or EmDash. Import Core's root only, never `/cli` or another subpath: the boundary test enforces it and the root is workerd-safe. Graph: [`PACKAGE_ARCHITECTURE.md`](../../PACKAGE_ARCHITECTURE.md#constellation).
- **Portable model** (root export): layers, merge, drafts, releases, bundles, formats in [`src/`](./src/) — [`model.ts`](./src/model.ts), [`merge.ts`](./src/merge.ts), [`changes.ts`](./src/changes.ts), [`releases.ts`](./src/releases.ts), [`formats.ts`](./src/formats.ts).
- **Portable server** (`/server`, `/cloudflare`): the `fetch` handler, ports, SQL migrations and built-in passkey sign-in in [`src/server/`](./src/server/), plus [`cloudflare.ts`](./src/cloudflare.ts) (D1, R2, Access sign-in).
- **Node** (`/node`, bin): SQLite, file snapshots, `node:http` bridge, `init` and `recover` in [`src/node/`](./src/node/).
- **UI**: React app in [`ui/`](./ui/), built to `dist/ui`. It reuses `src/` logic so screens match the server.
- **Templates**: apps written by `init`, in [`template/`](./template/) (`common/`, `workers/`, `node/`).
- Policy (who may publish, token and sign-in rules) is in [`.oss-scanner/threat_model.md`](../../.oss-scanner/threat_model.md#identity-and-tokens-constellation); link it, don't restate it here.

## Common changes

- **Layer or merge rule** — [`merge.ts`](./src/merge.ts), then check what releases pick up. Tests: [`merge.test.ts`](./tests/merge.test.ts), [`releases.test.ts`](./tests/releases.test.ts).
- **Matching flag or translation list** — [`model.ts`](./src/model.ts), validation in [`parse.ts`](./src/server/parse.ts), bundle output in [`releases.ts`](./src/releases.ts), switches and examples in [`matching.ts`](./src/matching.ts) and [`ui/src/matching.ts`](./ui/src/matching.ts) (the UI wording). A new flag also belongs in Core's `GLOSSARY_ENTRY_FLAGS` first.
- **Release or bundle output** — [`releases.ts`](./src/releases.ts) (`planReleases`, `buildBundle`). Reference: the "bundle loaded by PolyStella's glossary loader" tests in [`releases.test.ts`](./tests/releases.test.ts) parse the bundle with Core's [`parseGlossaryBundle`](../core/src/glossary-schema.ts) and hash it with [`hashGlossary`](../core/src/cli/glossary.ts); they also prove an untouched locale keeps its version and hash when another locale is released. Review compatibility with Core's parser and its consumers (Astro, EmDash) first, since glossary hashes feed the [cache key](../../ARCHITECTURE.md#cache-key); a shape change needs asking first.
- **HTTP route or validation** — add the route in [`handler.ts`](./src/server/handler.ts) and input checks in [`parse.ts`](./src/server/parse.ts), with grant checks like the publish route; if trust changes, update the threat model. Reference: publish, grant and bundle tests in [`server.test.ts`](./tests/server.test.ts); then wire the screen in [`ui/src/sync.ts`](./ui/src/sync.ts) ([`sync.test.ts`](./ui/src/sync.test.ts)).
- **Database table or column** — append a new array to `MIGRATIONS` in [`sql.ts`](./src/server/sql.ts); never edit an earlier one, and keep statements idempotent where you can (`migrate` tolerates losing a race to another isolate, so an `ALTER` is fine). Every test in [`server.test.ts`](./tests/server.test.ts) migrates a fresh SQLite database; D1 runs the same SQL.
- **Import/export format** — [`formats.ts`](./src/formats.ts) (`polystellaYaml`) and the app example [`example-format.ts`](./template/common/src/example-format.ts). Tests: [`formats.test.ts`](./tests/formats.test.ts), [`example-format.test.ts`](./tests/example-format.test.ts).
- **Node host or CLI** — [`node/http.ts`](./src/node/http.ts), [`node/cli.ts`](./src/node/cli.ts). Tests: [`node-http.test.ts`](./tests/node-http.test.ts), [`init.test.ts`](./tests/init.test.ts); sign-in and `recover` are in [`passkeys.test.ts`](./tests/passkeys.test.ts).
- **Generated app template** — edit [`template/`](./template/) and [`init.ts`](./src/node/init.ts); example entry files are [`worker.ts`](./template/workers/src/worker.ts) and [`server.ts`](./template/node/src/server.ts). Test: [`init.test.ts`](./tests/init.test.ts).
- **UI screen** — [`ui/src/screens/`](./ui/src/screens/) and pure helpers like [`describe.ts`](./ui/src/describe.ts) ([`describe.test.ts`](./ui/src/describe.test.ts)). Look at it with `pnpm playground:constellation:dev`.

## Local rules

- Root, `/server` and `/cloudflare` use Web APIs only; Node imports belong under `src/node/` ([boundary test](../../tests/boundaries/reusable-packages.test.ts), [workerd test](../../tests/workerd/portability.test.ts)).
- A publish cuts one numbered release per affected content source (`planReleases`, from `changedSources`), numbered per `{project, source}`, and a release's snapshot key (`bundles/{project}/{source}/{number}-{id}`) is never reused: `publish` writes a fresh key. Pins, last fetches and bundle URLs (`/glossaries/{project}/{source}[@{N}].json`, exactly two segments) are per source; the read token stays per project. A deleted source's ids are in `retired_sources`, and the bundle route answers 410 for them, after the token check. Deleting a project retires all its sources and removes its delivery rows in the same publish.
- Layers are `{project, source, locale}`, six per source view (`layersFor`); each source's bundle is its view. Deleting a source deletes its published entries in the same `publish` and records its id in `retired_sources`, which only the server writes; deleting a project records all its sources, so its id can't come back and `isDeletedProject` (a retired `default`) is the one check `canPublish`, the re-add refusal and the UI share; the draft and publish routes refuse entries in a missing source and retired ids. Every publish inserts the next `publishes` number in its write, so of two publishes read from the same state only one writes, even when neither cuts a release.
- Entry states: an on or off `marker` stores only its link (the text and `ignoreCase` for preferred translations and Do not translate) and its state, never a copy; effective functions hide off rows unless asked for `includeOff`. Review flags (`reviews` table) are raised inside `publish`, from [`raisedReviews`](./src/reviews.ts), and cleared there when the entry is edited or reset; `POST /api/reviews/keep` is the only other way to clear one: it needs a grant on the entry's layer and deletes only the flag the client saw.
- Entries store PolyStella's own flags (`ignoreCase`, `inflections`, `warnOnly`; [`GlossaryEntryFlags`](../core/src/glossary.ts)) and take its defaults from Core's `entryFlag`: both off, `warnOnly` following `inflections`. The bundle sends a flag only when it differs from that default and an array only for several different translations (`otherTranslations` after `translation`), so entries without any stay plain strings; keep drafts, merge and bundle in agreement. Live examples in the editor come from Core's `selectGlossaryForText` ([`matching.ts`](./src/matching.ts)), never a copy of its rules; [`matching.test.ts`](./tests/matching.test.ts) checks them against a parsed bundle.
- A change keeps its first `before` ([`recordChange`](./src/changes.ts), [`changes.test.ts`](./tests/changes.test.ts)); the draft route refuses to move an entry between layers.
- `init` fills `{{name}}`, `{{version}}` and `{{date}}` in template files and renames the dotless `gitignore`: keep both.
- Changeset: the package is private, so Constellation-only changes get an empty changeset (`pnpm changeset add --empty`) with a one-line description; a change that also touches a public package needs that package's release entry.

## Verification

- Run every command from the workspace root. Setup: `pnpm install --frozen-lockfile` (Node 24 recommended; the Node adapters use `node:sqlite`).
- Fast loop: `pnpm verify constellation` (formatting, lint, generated context, Core and library builds, tests, typecheck).
- One test file: build once with `pnpm build:internal && pnpm --filter @cloudflare/polystella-constellation build:lib`, then `pnpm --filter @cloudflare/polystella-constellation exec vitest run tests/releases.test.ts`. UI tests live under `ui/src/` and run with the same command.
- Portable code: `pnpm test:boundaries` and `pnpm test:workerd`.
- Template, init or exports: `pnpm check:packages` (builds first, then installs the packed packages in a temporary consumer, so it needs registry access; use `--skip-build` only right after a full `pnpm build`).
- Before pushing: `pnpm verify`.
