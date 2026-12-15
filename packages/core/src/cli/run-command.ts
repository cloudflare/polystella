import { errorMessage } from "./internal.js";

export interface CatalogCommandDependencies {
  cwd: string;
  log(message: string): void;
  warn(message: string): void;
  err(message: string): void;
  signal?: AbortSignal | undefined;
}

interface CatalogCommandHandler<Args> {
  usage: string;
  parse(argv: ReadonlyArray<string>): Args;
  run(args: Args, dependencies: CatalogCommandDependencies): Promise<number>;
}

interface CatalogCommandEntry {
  summary: string;
  load(): Promise<{
    usage: string;
    /** Parses argv (throws on bad flags) and returns the deferred run. */
    prepare(argv: ReadonlyArray<string>, dependencies: CatalogCommandDependencies): () => Promise<number>;
  }>;
}

// Handlers load on first use so a host importing this module for names and help stays light.
function catalogCommand<Args>(summary: string, load: () => Promise<CatalogCommandHandler<Args>>): CatalogCommandEntry {
  return {
    summary,
    load: async () => {
      const handler = await load();
      return {
        usage: handler.usage,
        prepare: (argv, dependencies) => {
          const args = handler.parse(argv);
          return () => handler.run(args, dependencies);
        },
      };
    },
  };
}

const CATALOG_COMMANDS = {
  "check-ui": catalogCommand("Check locale catalogs for drift. Runs offline.", async () => {
    const handler = await import("./check-ui.js");
    return { usage: handler.CHECK_UI_USAGE, parse: handler.parseCheckUiArgs, run: handler.runCheckUi };
  }),
  "sync-ui": catalogCommand("Reconcile locale catalog keys. Runs offline.", async () => {
    const handler = await import("./sync-ui.js");
    return { usage: handler.SYNC_UI_USAGE, parse: handler.parseSyncUiArgs, run: handler.runSyncUi };
  }),
  "translate-ui": catalogCommand("Sync and translate empty catalog values.", async () => {
    const handler = await import("./translate-ui.js");
    return { usage: handler.TRANSLATE_UI_USAGE, parse: handler.parseTranslateUiArgs, run: handler.runTranslateUi };
  }),
} satisfies Record<string, CatalogCommandEntry>;

export type CatalogCommand = keyof typeof CATALOG_COMMANDS;

const CATALOG_COMMAND_NAMES = Object.keys(CATALOG_COMMANDS) as ReadonlyArray<string>;

export const CATALOG_CLI_USAGE = `polystella <command>

Catalog commands:
${CATALOG_COMMAND_NAMES.map((name) => `  ${name.padEnd(12)}  ${CATALOG_COMMANDS[name as CatalogCommand].summary}`).join("\n")}

Run polystella <command> --help for command flags.`;

export function isCatalogCommand(value: string | undefined): value is CatalogCommand {
  return value !== undefined && CATALOG_COMMAND_NAMES.includes(value);
}

export async function runCatalogCommand(
  command: CatalogCommand,
  argv: ReadonlyArray<string>,
  dependencies: CatalogCommandDependencies,
): Promise<number> {
  const loaded = await CATALOG_COMMANDS[command].load();
  let execute: () => Promise<number>;
  try {
    execute = loaded.prepare(argv, dependencies);
  } catch (error) {
    dependencies.err(`[polystella] ${(error as Error).message}\n`);
    dependencies.err(loaded.usage);
    return 1;
  }
  try {
    return await execute();
  } catch (error) {
    // Unreadable catalog files (bad JSON, an array value) are input errors, not crashes.
    const message = errorMessage(error);
    dependencies.err(message.startsWith("[polystella]") ? message : `[polystella] ${message}`);
    return 1;
  }
}
