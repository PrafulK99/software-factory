/** Command-line options of `factory init` and `factory schemas`. */

export interface InitArgs {
  /** The repository directory; default the current directory. */
  dir: string | undefined;
  verifyOnly: boolean;
  agentrailJob?: string;
  /** Overwrite files that exist. */
  force: boolean;
  /** Say what would be written and write nothing. */
  dryRun: boolean;
  /** Write `.vscode/settings.json`. */
  editor: boolean;
  json: boolean;
}

export type InitParsed = { ok: true; args: InitArgs } | { ok: false; message: string } | "help";

export function parseInitArgs(argv: readonly string[]): InitParsed {
  const args: InitArgs = {
    dir: undefined,
    verifyOnly: false,
    force: false,
    dryRun: false,
    editor: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "-h" || a === "--help") return "help";
    if (a === "--verify-only") args.verifyOnly = true;
    else if (a === "--agentrail-job") {
      const job = argv[++i]?.trim();
      if (!job || job.startsWith("--") || job.length > 500 || args.agentrailJob)
        return {
          ok: false,
          message: "Supply one --agentrail-job with a job of 1 to 500 characters.",
        };
      args.agentrailJob = job;
    } else if (a === "--force") args.force = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--no-editor") args.editor = false;
    else if (a === "--json") args.json = true;
    else if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
    else if (args.dir !== undefined) return { ok: false, message: `unexpected argument: ${a}` };
    else args.dir = a;
  }
  return { ok: true, args };
}

export const INIT_USAGE_LINE =
  "factory init [dir] [--verify-only] [--agentrail-job <job>] [--force] [--dry-run] [--no-editor] [--json]";

export const INIT_USAGE = `init      Write .factory/ for a repository from what is detected in it: the package manager, the
          test, lint and type-check commands, and a devcontainer. Writes factory.yaml, the
          workflows, their gates, a runner with the detected commands, the JSON Schemas
          (.factory/.schemas/) and the editor mapping, then runs \`validate\` on the result.
          Offline: it reads files and starts nothing.

init options:
  --verify-only  Only what verify-only mode needs: the github.pull_request intake source
                 (labels and agent authors), the verify.pull-request workflow, its gates and
                 the runner. Without it, also dev.issue-to-pr and its agents.
  --agentrail-job <job>
                 Add an advisory simulation for a deployed web app. Running the gate uses
                 AGENTRAIL_API_KEY and workspace quota. Setup makes no API calls.
  --force        Overwrite files that already exist. Without it an existing file is never
                 changed; it is reported as skipped.
  --dry-run      Print what would be written and write nothing.
  --no-editor    Don't write .vscode/settings.json.
  --json         Print the result as JSON.

init exit codes: 0 written (or nothing to write) and the result validates, 1 the result does
not validate, 2 usage.
`;

export interface SchemasArgs {
  /** A project directory or a `.factory` directory; undefined searches upward. */
  dir: string | undefined;
  /** Write nothing; exit 1 when the copies in the repository are missing or out of date. */
  check: boolean;
  /** Add or update the schema modeline at the top of every file in `.factory/`. */
  modelines: boolean;
  editor: boolean;
  json: boolean;
}

export type SchemasParsed =
  | { ok: true; args: SchemasArgs }
  | { ok: false; message: string }
  | "help";

export function parseSchemasArgs(argv: readonly string[]): SchemasParsed {
  const args: SchemasArgs = {
    dir: undefined,
    check: false,
    modelines: true,
    editor: true,
    json: false,
  };
  for (const a of argv) {
    if (a === "-h" || a === "--help") return "help";
    if (a === "--check") args.check = true;
    else if (a === "--modelines") args.modelines = true;
    else if (a === "--no-editor") args.editor = false;
    else if (a === "--json") args.json = true;
    else if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
    else if (args.dir !== undefined) return { ok: false, message: `unexpected argument: ${a}` };
    else args.dir = a;
  }
  return { ok: true, args };
}

export const SCHEMAS_USAGE_LINE =
  "factory schemas [dir] [--check] [--modelines] [--no-editor] [--json]";

export const SCHEMAS_USAGE = `schemas   Write the v1beta1 JSON Schemas into .factory/.schemas/ and map them in
          .vscode/settings.json (yaml.schemas), so an editor completes and checks .factory/
          files with no network. Run it again after upgrading the CLI.

schemas options:
  --check        Write nothing; exit 1 when the schemas in the repository are missing or differ
                 from this CLI's.
  --modelines    Add or update (default) the \`# yaml-language-server: $schema=…\` first line of
                 every YAML file in .factory/. Pack-pinned files are left untouched — a pack owns
                 them and \`factory pack verify\` guards their digests; the default editor mapping
                 covers them without a modeline (#431).
  --no-editor    Don't write the editor mapping (.vscode/settings.json). Pack-pinned files rely
                 on it when present, since they get no modeline.
  --json         Print the result as JSON.

schemas exit codes: 0 written, or up to date; 1 --check found them missing or out of date;
2 usage, or no .factory directory.
`;
