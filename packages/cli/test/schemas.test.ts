/**
 * Offline editor support: the schema copies in `.factory/.schemas/`, the modelines, the VS Code
 * mapping, and `factory schemas` keeping them in step with the CLI.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { integrity } from "@agentrail/config";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import {
  modelineFor,
  SCHEMA_MAP,
  schemaFiles,
  schemaFor,
  vscodeSchemas,
  vscodeSettings,
  withModeline,
} from "../src/editor.ts";
import { run, runAsync } from "../src/main.ts";
import { KINDS } from "../src/seams.ts";
import { type Files, type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
const repoOf = (files: Files) => {
  const repo = tempRepo(files);
  repos.push(repo);
  return repo;
};
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

const GATE = `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: secret_scan }
spec: { kind: builtin.secret_scan, enforcement: hard_mandatory }
`;
const FACTORY = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  pools: { local: { providers: [{ type: docker, isolation: container }] } }
  routing: [{ default: local }]
`;
const MINIMAL: Files = {
  ".factory/factory.yaml": FACTORY,
  ".factory/gates/secret_scan.yaml": GATE,
  ".factory/policy/notes.yaml": "a: 1\n",
};

function refs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) for (const n of node) refs(n, out);
  else if (typeof node === "object" && node !== null)
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") out.push(value);
      else refs(value, out);
    }
  return out;
}

function resolvePointer(doc: unknown, pointer: string): unknown {
  let cur = doc;
  for (const raw of pointer.split("/").slice(1)) {
    const seg = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

describe("the schema copies", () => {
  const files = schemaFiles();
  const schemas = new Map(
    files.filter((f) => f.name.endsWith(".json")).map((f) => [f.name, JSON.parse(f.content)]),
  );

  it("cover every configuration kind, plus what they refer to and a README", () => {
    expect(SCHEMA_MAP.map((m) => m.kind).sort()).toEqual([...KINDS].sort());
    for (const m of SCHEMA_MAP) expect(schemas.has(`${m.schema}.schema.json`)).toBe(true);
    expect(schemas.has("common.schema.json")).toBe(true);
    expect(files.some((f) => f.name === "README.md")).toBe(true);
    // Runtime records (events, the evidence card) are not something a repository edits.
    expect(schemas.has("events.schema.json")).toBe(false);
  });

  it("resolve with no network: no $id, and every $ref lands in a file beside it", () => {
    let checked = 0;
    for (const [name, schema] of schemas) {
      expect(schema.$id, name).toBeUndefined();
      for (const ref of refs(schema)) {
        expect(ref, `${name}: ${ref}`).not.toMatch(/^[a-z][a-z0-9+.-]*:/i);
        const [file, pointer = ""] = ref.split("#");
        const target = file === "" ? schema : schemas.get(file as string);
        expect(target, `${name}: ${ref} names a file that isn't written`).toBeDefined();
        expect(resolvePointer(target, pointer), `${name}: ${ref}`).toBeDefined();
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  it("are the same on every call, so --check can compare", () => {
    expect(schemaFiles()).toEqual(files);
  });
});

describe("modelines", () => {
  it("point at the schema for a file's location, by a relative path", () => {
    expect(schemaFor("factory.yaml")).toBe("factory");
    expect(schemaFor("workflows/a/b.yaml")).toBe("workflow-template");
    expect(schemaFor("policy/x.yaml")).toBeUndefined();
    expect(schemaFor("other.yaml")).toBeUndefined();
    expect(modelineFor("factory.yaml")).toBe(
      "# yaml-language-server: $schema=.schemas/factory.schema.json",
    );
    expect(modelineFor("gates/tests.yaml")).toBe(
      "# yaml-language-server: $schema=../.schemas/gate.schema.json",
    );
    expect(modelineFor("workflows/team/x.yaml")).toBe(
      "# yaml-language-server: $schema=../../.schemas/workflow-template.schema.json",
    );
  });

  it("are added once, replace an old one, and leave other files alone", () => {
    const added = withModeline(GATE, "gates/secret_scan.yaml");
    expect(added).toBe(`# yaml-language-server: $schema=../.schemas/gate.schema.json\n${GATE}`);
    expect(withModeline(added, "gates/secret_scan.yaml")).toBe(added);

    const old = `# A gate.\n# yaml-language-server: $schema=https://example.invalid/gate.json\n${GATE}`;
    expect(withModeline(old, "gates/secret_scan.yaml")).toBe(
      `# A gate.\n# yaml-language-server: $schema=../.schemas/gate.schema.json\n${GATE}`,
    );
    // A comment further down that merely looks like one is not the modeline.
    const later = `${GATE}# yaml-language-server: $schema=x.json\n`;
    expect(withModeline(later, "gates/secret_scan.yaml")).toBe(
      `# yaml-language-server: $schema=../.schemas/gate.schema.json\n${later}`,
    );
    expect(withModeline("a: 1\n", "policy/notes.yaml")).toBe("a: 1\n");
  });
});

describe("the VS Code mapping", () => {
  it("maps each location to its local schema", () => {
    const mapping = vscodeSchemas("/repo", "/repo/.factory");
    expect(mapping["./.factory/.schemas/factory.schema.json"]).toEqual([".factory/factory.yaml"]);
    expect(mapping["./.factory/.schemas/gate.schema.json"]).toEqual([
      ".factory/gates/**/*.yaml",
      ".factory/gates/**/*.yml",
    ]);
    expect(Object.keys(mapping)).toHaveLength(SCHEMA_MAP.length);
    const nested = vscodeSchemas("/repo", "/repo/services/api/.factory");
    expect(nested["./services/api/.factory/.schemas/runner.schema.json"]).toEqual([
      "services/api/.factory/runners/**/*.yaml",
      "services/api/.factory/runners/**/*.yml",
    ]);
  });

  it("creates the settings, merges into plain JSON, and never rewrites a file with comments", () => {
    const repo = repoOf(MINIMAL);
    const factoryDir = join(repo.dir, ".factory");
    const settings = join(repo.dir, ".vscode/settings.json");
    const go = (merge: boolean, write = true) =>
      vscodeSettings(repo.dir, factoryDir, { merge, write });

    expect(go(false, false).action).toBe("created");
    expect(existsSync(settings)).toBe(false);
    expect(go(false).action).toBe("created");
    expect(go(false).action).toBe("unchanged");

    writeFileSync(
      settings,
      JSON.stringify({ "editor.tabSize": 2, "yaml.schemas": { "./mine.json": ["x.yaml"] } }),
    );
    const skipped = go(false);
    expect(skipped.action).toBe("skipped");
    if (skipped.action === "skipped") expect(skipped.snippet).toContain("yaml.schemas");
    expect(go(true).action).toBe("updated");
    const merged = JSON.parse(readFileSync(settings, "utf8"));
    expect(merged["editor.tabSize"]).toBe(2);
    expect(merged["yaml.schemas"]["./mine.json"]).toEqual(["x.yaml"]);
    expect(merged["yaml.schemas"]["./.factory/.schemas/gate.schema.json"]).toBeDefined();
    expect(go(true).action).toBe("unchanged");

    const jsonc = '{\n  // my settings\n  "editor.tabSize": 2,\n}\n';
    writeFileSync(settings, jsonc);
    const left = go(true);
    expect(left.action).toBe("skipped");
    expect(readFileSync(settings, "utf8")).toBe(jsonc);
  });
});

describe("factory schemas", () => {
  const schemas = (repo: TempRepo, ...flags: string[]) =>
    run(["schemas", ...flags], { cwd: repo.dir });

  it("writes the schemas and the mapping, and --check passes afterwards", () => {
    const repo = repoOf(MINIMAL);
    const before = schemas(repo, "--check");
    expect(before.code).toBe(1);
    expect(before.stdout).toContain("missing   .factory/.schemas/gate.schema.json");
    expect(before.stdout).toContain("are missing or out of date. Run `factory schemas`.");
    expect(existsSync(join(repo.dir, ".factory/.schemas"))).toBe(false);

    const out = schemas(repo);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("  created   .factory/.schemas/factory.schema.json");
    expect(out.stdout).toContain("  created   .vscode/settings.json");
    const written = JSON.parse(
      readFileSync(join(repo.dir, ".factory/.schemas/gate.schema.json"), "utf8"),
    );
    expect(written.title ?? written.$schema).toBeDefined();

    const after = schemas(repo, "--check");
    expect(after.code).toBe(0);
    expect(after.stdout).toContain("factory schemas: up to date");
    expect(schemas(repo).stdout).toContain("already up to date");
    // The copies don't disturb validation: `.schemas/` holds no YAML.
    expect(run(["validate"], { cwd: repo.dir }).stdout).toContain("0 errors");
  });

  it("refreshes a copy that was edited or is from an older CLI", () => {
    const repo = repoOf(MINIMAL);
    schemas(repo);
    const copy = join(repo.dir, ".factory/.schemas/gate.schema.json");
    writeFileSync(copy, "{}\n");
    const check = schemas(repo, "--check", "--json");
    expect(check.code).toBe(1);
    expect(JSON.parse(check.stdout).files).toContainEqual({
      path: ".factory/.schemas/gate.schema.json",
      action: "stale",
    });
    expect(readFileSync(copy, "utf8")).toBe("{}\n");
    const out = schemas(repo);
    expect(out.stdout).toContain("  updated   .factory/.schemas/gate.schema.json");
    expect(readFileSync(copy, "utf8")).not.toBe("{}\n");
  });

  it("--modelines adds the first line to files that have a schema", () => {
    const repo = repoOf(MINIMAL);
    const out = schemas(repo, "--modelines", "--no-editor");
    expect(out.code).toBe(0);
    expect(existsSync(join(repo.dir, ".vscode"))).toBe(false);
    expect(out.stdout).toContain("  updated   .factory/gates/secret_scan.yaml");
    expect(readFileSync(join(repo.dir, ".factory/gates/secret_scan.yaml"), "utf8")).toBe(
      `# yaml-language-server: $schema=../.schemas/gate.schema.json\n${GATE}`,
    );
    expect(readFileSync(join(repo.dir, ".factory/policy/notes.yaml"), "utf8")).toBe("a: 1\n");
    expect(schemas(repo, "--modelines", "--no-editor").stdout).not.toContain("updated");
    // A modeline is a comment: the files still validate.
    expect(run(["validate"], { cwd: repo.dir }).code).toBe(0);
  });

  it("prints the snippet to add when the settings file can't be rewritten", () => {
    const repo = repoOf(MINIMAL);
    mkdirSync(join(repo.dir, ".vscode"));
    writeFileSync(join(repo.dir, ".vscode/settings.json"), "{ /* mine */ }\n");
    const out = schemas(repo);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Add this to .vscode/settings.json yourself:");
    expect(out.stdout).toContain('"yaml.schemas"');
  });

  it("exits 2 without a .factory directory or with a bad command line", () => {
    const repo = repoOf({ "README.md": "x\n" });
    const out = schemas(repo, repo.dir);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("no .factory directory");
    expect(parseArgs(["schemas", "--bogus"])).toMatchObject({ command: "error" });
    expect(parseArgs(["schemas", "--check", "--modelines", "--no-editor", "--json", "d"])).toEqual({
      command: "schemas",
      args: { dir: "d", check: true, modelines: true, editor: false, json: true },
    });
  });

  it("leaves pack-pinned files untouched, in write and --check modes", async () => {
    const repo = repoOf(MINIMAL);
    const pack = {
      name: "acme-gates",
      version: "1.0",
      files: [
        {
          path: "gates/secret_scan.yaml",
          sha256: createHash("sha256").update(GATE).digest("hex"),
        },
      ],
    };
    writeFileSync(
      join(repo.dir, ".factory/factory.lock"),
      JSON.stringify({
        lockVersion: 1,
        packs: [{ ...pack, source: "packs/acme-gates", integrity: integrity(pack) }],
      }),
    );
    const out = schemas(repo, "--modelines", "--no-editor");
    expect(out.code, out.stderr).toBe(0);
    // The pinned gate keeps its exact bytes; the factory doc got its modeline.
    expect(readFileSync(join(repo.dir, ".factory/gates/secret_scan.yaml"), "utf8")).toBe(GATE);
    expect(out.stdout).toContain("  pinned    .factory/gates/secret_scan.yaml (a pack pins it");
    expect(readFileSync(join(repo.dir, ".factory/factory.yaml"), "utf8")).toBe(
      `# yaml-language-server: $schema=.schemas/factory.schema.json\n${FACTORY}`,
    );
    // The pins still verify, and --check stays green with the pin in place.
    expect((await runAsync(["pack", "verify"], { cwd: repo.dir })).code).toBe(0);
    const check = schemas(repo, "--modelines", "--no-editor", "--check");
    expect(check.code, check.stderr).toBe(0);
    expect(check.stdout).toContain("up to date");
    // A rerun has nothing to write: a pin left alone is not a write, so the summary says
    // "already up to date", not "0 written" (#431).
    const again = schemas(repo, "--modelines", "--no-editor");
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("already up to date");
  });

  it("pins the file, not just its name, when only the case differs", () => {
    const repo = repoOf(MINIMAL);
    const pack = {
      name: "acme-gates",
      version: "1.0",
      files: [
        {
          path: "gates/secret_scan.yaml",
          sha256: createHash("sha256").update(GATE).digest("hex"),
        },
      ],
    };
    writeFileSync(
      join(repo.dir, ".factory/factory.lock"),
      JSON.stringify({
        lockVersion: 1,
        packs: [{ ...pack, source: "packs/acme-gates", integrity: integrity(pack) }],
      }),
    );
    // Whether this filesystem treats a differently-cased name as the same file decides
    // what the pin match owes: the pinned bytes stay untouched either way, and on a
    // case-sensitive disk the other file still gets its modeline (#431).
    writeFileSync(join(repo.dir, "case-probe"), "");
    const caseInsensitive = existsSync(join(repo.dir, "Case-Probe"));
    rmSync(join(repo.dir, "case-probe"), { force: true });
    writeFileSync(join(repo.dir, ".factory/gates/Secret_Scan.yaml"), GATE);
    const out = schemas(repo, "--modelines", "--no-editor");
    expect(out.code, out.stderr).toBe(0);
    expect(readFileSync(join(repo.dir, ".factory/gates/secret_scan.yaml"), "utf8")).toBe(GATE);
    if (caseInsensitive)
      // The two names are one file here: it is the pinned bytes, and no modeline is added.
      expect(out.stdout).toContain("pinned");
    // A case-sensitive disk: a differently-cased name is another file, and it still
    // gets its modeline while the pinned one keeps its exact bytes.
    else
      expect(readFileSync(join(repo.dir, ".factory/gates/Secret_Scan.yaml"), "utf8")).toBe(
        `# yaml-language-server: $schema=../.schemas/gate.schema.json\n${GATE}`,
      );
  });

  it("serves a workspace whose .factory is a symlink when no lock is present", () => {
    const repo = repoOf(MINIMAL);
    const real = join(repo.dir, ".factory-real");
    renameSync(join(repo.dir, ".factory"), real);
    try {
      symlinkSync(real, join(repo.dir, ".factory"));
    } catch {
      // Where symlinks need privileges this platform doesn't grant, the scenario can't run.
      return;
    }
    const out = schemas(repo, "--modelines", "--no-editor");
    expect(out.code, out.stderr).toBe(0);
    // The link is followed: the factory doc behind it got its modeline, no lock needed.
    expect(readFileSync(join(real, "factory.yaml"), "utf8")).toBe(
      `# yaml-language-server: $schema=.schemas/factory.schema.json\n${FACTORY}`,
    );
  });

  it("modifies nothing when factory.lock is malformed", () => {
    const repo = repoOf(MINIMAL);
    writeFileSync(join(repo.dir, ".factory/factory.lock"), "{ not json\n");
    const out = schemas(repo, "--modelines");
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("Invalid factory.lock");
    expect(out.stderr).toContain("no files were modified");
    // Nothing was written and nothing was touched: neither the schemas nor a modeline.
    expect(existsSync(join(repo.dir, ".factory/.schemas"))).toBe(false);
    expect(readFileSync(join(repo.dir, ".factory/gates/secret_scan.yaml"), "utf8")).toBe(GATE);
    expect(readFileSync(join(repo.dir, ".factory/factory.yaml"), "utf8")).toBe(FACTORY);
  });
});
