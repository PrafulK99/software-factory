/**
 * `factory schemas`: the JSON Schemas and the editor mapping in the repository (editor.ts), kept
 * in step with the CLI. `factory init` writes the same files once; this command refreshes them.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pinnedPaths } from "@agentrail/config";
import {
  type EditorOutcome,
  modelineFor,
  SCHEMA_DIR,
  schemaFiles,
  vscodeSettings,
  withModeline,
} from "./editor.ts";
import type { SchemasArgs } from "./init-args.ts";
import { findFactoryDir } from "./workspace.ts";

export interface FileOutcome {
  /** Path from the project directory, `/`-separated. */
  path: string;
  action:
    | "created"
    | "updated"
    | "unchanged"
    | "skipped"
    | "missing"
    | "stale"
    /** A pack pins the file's digest; the command leaves it to the pack (#431). */
    | "pinned";
  /** Why a file was skipped. */
  why?: string;
}

export interface CommandRuntime {
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
}

const toPosix = (p: string) => (sep === "/" ? p : p.split(sep).join("/"));

/** Formatters may reflow generated JSON without changing the local schema. */
function matches(name: string, current: string | undefined, generated: string): boolean {
  if (current === generated) return true;
  if (current === undefined || !name.endsWith(".json")) return false;
  try {
    return isDeepStrictEqual(JSON.parse(current), JSON.parse(generated));
  } catch {
    return false;
  }
}

/**
 * Writes `.factory/.schemas/`. With `overwrite` off, a copy that differs is left alone and
 * reported as skipped; with `write` off nothing is written and the outcome says what is out of
 * date (`missing`, `stale`).
 */
export function writeSchemas(
  factoryDir: string,
  display: string,
  options: { overwrite: boolean; write: boolean },
): FileOutcome[] {
  const out: FileOutcome[] = [];
  for (const file of schemaFiles()) {
    const abs = join(factoryDir, SCHEMA_DIR, file.name);
    const path = `${display}/${SCHEMA_DIR}/${file.name}`;
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
    if (matches(file.name, current, file.content)) {
      out.push({ path, action: "unchanged" });
    } else if (!options.write) {
      out.push({ path, action: current === undefined ? "missing" : "stale" });
    } else if (current !== undefined && !options.overwrite) {
      out.push({
        path,
        action: "skipped",
        why: "exists and differs; `factory schemas` refreshes it",
      });
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, file.content);
      out.push({ path, action: current === undefined ? "created" : "updated" });
    }
  }
  return out;
}

function yamlFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name;
    const abs = join(dir, name);
    if (entry.isDirectory()) {
      // A nested .factory/ is an overlay with its own schemas path; dot directories hold no config.
      if (!name.startsWith(".")) out.push(...yamlFiles(abs));
    } else if (entry.isFile() && /\.ya?ml$/i.test(name)) out.push(abs);
  }
  return out.sort();
}

/**
 * Whether a pack pins this file. A case-only difference in the name is the same file
 * only where the filesystem says so: on a case-insensitive disk it is the pinned bytes
 * and must be left alone, while on a case-sensitive one it is another file that still
 * gets its modeline (#431).
 */
function isPinned(factoryDir: string, abs: string, rel: string, pinned: Set<string>): boolean {
  const lower = rel.toLowerCase();
  for (const path of pinned) {
    if (path.toLowerCase() !== lower) continue;
    if (path === rel) return true;
    try {
      const file = statSync(join(factoryDir, path));
      const self = statSync(abs);
      // The same inode under both names: one file, whichever casing the walk found.
      if (file.dev === self.dev && file.ino === self.ino) return true;
    } catch {
      // The pin names a file this checkout doesn't have: no identity to protect.
    }
  }
  return false;
}

/**
 * Adds or updates the schema modeline of every YAML file that has a schema. A pack pins
 * its files' digests (`pinned`, from `factory.lock`), so a modeline edit would break
 * `factory pack verify` and `factory apply` with "Digest mismatch"; pinned files are left
 * to the pack, and the editor mapping covers them without a modeline (#431).
 */
function writeModelines(
  factoryDir: string,
  display: string,
  write: boolean,
  pinned: Set<string>,
): FileOutcome[] {
  const out: FileOutcome[] = [];
  for (const abs of yamlFiles(factoryDir)) {
    const rel = toPosix(relative(factoryDir, abs));
    if (modelineFor(rel) === undefined) continue;
    if (isPinned(factoryDir, abs, rel, pinned)) {
      out.push({
        path: `${display}/${rel}`,
        action: "pinned",
        why: "a pack pins it; `factory pack verify` guards its digest",
      });
      continue;
    }
    const text = readFileSync(abs, "utf8");
    const next = withModeline(text, rel);
    if (write && next !== text) writeFileSync(abs, next);
    out.push({
      path: `${display}/${rel}`,
      action: next === text ? "unchanged" : write ? "updated" : "stale",
    });
  }
  return out;
}

export function editorOutcome(o: EditorOutcome): FileOutcome {
  return o.action === "skipped"
    ? { path: o.path, action: "skipped", why: o.why }
    : { path: o.path, action: o.action };
}

export function outcomeLine(f: FileOutcome): string {
  return `  ${f.action.padEnd(9)} ${f.path}${f.why ? ` (${f.why})` : ""}\n`;
}

export function schemas(args: SchemasArgs, rt: CommandRuntime): number {
  const found = findFactoryDir(args.dir, rt.cwd);
  if (!found.ok) {
    rt.err(`factory: ${found.error}\n`);
    return 2;
  }
  const projectDir = dirname(found.root);
  const display = toPosix(relative(projectDir, found.root));
  // The lock is read before anything is written, so a malformed `factory.lock` surfaces as a
  // clean error with no file modified — a modeline edit would break the pins it guards (#431).
  let pinned = new Set<string>();
  if (args.modelines) {
    try {
      pinned = pinnedPaths(found.root);
    } catch (error) {
      rt.err(`factory: ${(error as Error).message}; no files were modified\n`);
      return 2;
    }
  }
  const files = writeSchemas(found.root, display, { overwrite: true, write: !args.check });
  if (args.modelines) files.push(...writeModelines(found.root, display, !args.check, pinned));
  let editor: EditorOutcome | undefined;
  if (args.editor) {
    editor = vscodeSettings(projectDir, found.root, { merge: true, write: !args.check });
    // In --check mode "created" and "updated" mean "would be": the mapping isn't there yet.
    files.push(
      args.check && (editor.action === "created" || editor.action === "updated")
        ? { path: editor.path, action: editor.action === "created" ? "missing" : "stale" }
        : editorOutcome(editor),
    );
  }
  const outdated = files.filter(
    (f) => f.action === "missing" || f.action === "stale" || f.action === "skipped",
  );
  const ok = !args.check || outdated.length === 0;
  if (args.json) {
    rt.out(`${JSON.stringify({ ok, root: display, files }, null, 2)}\n`);
    return ok ? 0 : 1;
  }
  const changed = files.filter((f) => f.action !== "unchanged");
  // A pinned file is the command leaving the pack alone, not a write: the summary counts
  // what was written, and says "already up to date" when a pin was all there was (#431).
  const written = changed.filter((f) => f.action !== "pinned");
  for (const f of changed) rt.out(outcomeLine(f));
  if (editor?.action === "skipped")
    rt.out(`\nAdd this to ${editor.path} yourself:\n${editor.snippet}`);
  if (args.check)
    rt.out(
      ok
        ? `factory schemas: up to date (${files.length} files).\n`
        : `factory schemas: ${outdated.length} of ${files.length} files are missing or out of date. Run \`factory schemas\`.\n`,
    );
  else
    rt.out(
      `factory schemas: ${written.length === 0 ? "already up to date" : `${written.filter((f) => f.action !== "skipped").length} written`} (${display}/${SCHEMA_DIR}/).\n`,
    );
  return ok ? 0 : 1;
}
