import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/main.ts";
import type { ValidationReport } from "../src/validate.ts";

/** End-to-end check step 4, first half: every example validates, with no warnings either. */
const examples = join(import.meta.dirname, "..", "..", "..", "examples");

describe("factory validate examples", () => {
  it("exits 0 with no problems, using the real schema and CEL checkers", () => {
    const out = run(["validate", examples, "--json"], { cwd: examples });
    const report = JSON.parse(out.stdout) as ValidationReport;
    expect(report.problems).toEqual([]);
    expect(out.code).toBe(0);
    expect(report.seams).toEqual({
      schemas: { name: "contracts v1beta1", stub: false },
      cel: { name: "cel-go Wasm", stub: false },
    });
  });

  it("reads every YAML file: config, the overlay, pools, events and read models", () => {
    const out = run(["validate", examples, "--json"], { cwd: examples });
    const { files } = JSON.parse(out.stdout) as ValidationReport;
    expect(files).toHaveLength(40);
    expect(files).toEqual(
      expect.arrayContaining([
        "examples/factory.yaml",
        "examples/overlay/.factory/workflows/web.issue-to-pr.yaml",
        "examples/pools/vpc-prod-readonly.yaml",
        "examples/events/run-lifecycle.yaml",
        "examples/events/hosted-directory.yaml",
        "examples/events/domains-and-autonomy.yaml",
        "examples/events/scim.yaml",
        "examples/read-models/inbox-items.yaml",
      ]),
    );
  });

  it("ignores community recipes: examples/community/<recipe>/.factory is not merged in", () => {
    // A community recipe is a standalone workspace (validated on its own with
    // `factory validate examples/community/<recipe>`). If the parent workspace
    // loaded it, this gate — same metadata.name as examples/gates/secret_scan.yaml,
    // with an invalid spec — would collide and break the parent's validation and
    // its 40-file inventory.
    const copy = mkdtempSync(join(tmpdir(), "sf-examples-community-"));
    try {
      const root = join(copy, "examples");
      cpSync(examples, root, { recursive: true });
      const recipeGates = join(root, "community", "sample-recipe", ".factory", "gates");
      mkdirSync(recipeGates, { recursive: true });
      writeFileSync(
        join(recipeGates, "secret_scan.yaml"),
        [
          "apiVersion: factory/v1beta1",
          "kind: Gate",
          "metadata: { name: secret_scan }",
          "spec: { kind: not-a-real-gate-kind }",
          "",
        ].join("\n"),
      );
      const out = run(["validate", root, "--json"], { cwd: root });
      const report = JSON.parse(out.stdout) as ValidationReport;
      expect(report.problems).toEqual([]);
      expect(out.code).toBe(0);
      expect(report.files).toHaveLength(40);
      expect(report.files.some((f) => f.includes("community"))).toBe(false);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
