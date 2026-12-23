import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyOverlay,
  compileFactory,
  configBytes,
  configDigestOf,
  type FactoryDocument,
  hashBytes,
  parseConfig,
  type RunConfig,
  readFactoryDir,
} from "../src/index.ts";
import { compileWith, factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";
import { policyView } from "./policy-fixture.ts";

const wf = (file: string, data: Record<string, unknown>): FactoryDocument => ({
  file,
  data: { apiVersion: "factory/v1beta1", kind: "WorkflowTemplate", ...data },
});

describe("compileFactory", () => {
  it("refuses qualified agent inputs with an unknown stage or a missing output", async () => {
    const result = await compileFactory(
      [
        factoryYaml(),
        runnerYaml,
        wf(".factory/workflows/inputs.yaml", {
          metadata: { name: "inputs", version: 1 },
          spec: {
            artifacts: { change: { type: "git/change" }, notes: { type: "doc/markdown" } },
            stages: [
              { id: "make", kind: "agent", outputs: ["notes"] },
              {
                id: "use",
                kind: "agent",
                inputs: ["nosuchstage.change", "make.change"],
                outputs: ["change"],
              },
            ],
          },
        }),
      ],
      { loadAgent },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.map(({ path, code }) => [path, code])).toEqual([
      ["/spec/stages/1/inputs/0", "unknown-stage"],
      ["/spec/stages/1/inputs/1", "unknown-output"],
    ]);
  });

  // Issue #384: a gate stage publishes reports its gates produced, never a change.
  const gateOutputs = (outputs: string[], inputs: string[]) =>
    compileFactory(
      [
        factoryYaml(),
        runnerYaml,
        wf(".factory/workflows/mine.yaml", {
          metadata: { name: "mine", version: 1 },
          spec: {
            artifacts: {
              change: { type: "git/change" },
              findings: { type: "meta/findings" },
              transcript: { type: "harness/transcript" },
              session: { type: "harness/resume" },
            },
            stages: [
              { id: "mine", kind: "gate", gates: ["mine_ledger"], outputs },
              {
                id: "use",
                kind: "agent",
                ...(inputs.length ? { inputs } : {}),
                outputs: ["change"],
              },
            ],
            gates: { mine_ledger: { kind: "builtin.ledger_mine", enforcement: "hard_mandatory" } },
          },
        }),
      ],
      { loadAgent },
    );

  it("accepts a gate stage's declared output as a qualified agent input", async () => {
    const result = await gateOutputs(["findings"], ["mine.findings"]);
    expect(result.ok ? [] : result.error).toEqual([]);
  });

  it("refuses an undeclared or git/change gate stage output", async () => {
    const result = await gateOutputs(["nosuch", "change"], []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.map(({ path, code }) => [path, code])).toEqual([
      ["/spec/stages/0/outputs/0", "unknown-artifact"],
      ["/spec/stages/0/outputs/1", "gate-output-type"],
    ]);
  });

  it("refuses a harness transcript or resume bundle as a gate stage output", async () => {
    const result = await gateOutputs(["transcript", "session"], []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.map(({ path, code }) => [path, code])).toEqual([
      ["/spec/stages/0/outputs/0", "gate-output-type"],
      ["/spec/stages/0/outputs/1", "gate-output-type"],
    ]);
  });

  it("reads only declared artifacts, never an inherited member such as constructor", async () => {
    const result = await gateOutputs(["constructor"], []);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.map(({ path, code }) => [path, code])).toEqual([
      ["/spec/stages/0/outputs/0", "unknown-artifact"],
    ]);
  });

  it("refuses an input naming an output the gate stage doesn't declare", async () => {
    const result = await gateOutputs(["findings"], ["mine.change"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.map(({ path, code }) => [path, code])).toEqual([
      ["/spec/stages/1/inputs/0", "unknown-output"],
    ]);
  });

  for (const producer of ["earlier", "consumer", "later"]) {
    it(`checks the stage order for an input from ${producer}`, async () => {
      const result = await compileFactory(
        [
          factoryYaml(),
          runnerYaml,
          wf(".factory/workflows/inputs.yaml", {
            metadata: { name: "inputs", version: 1 },
            spec: {
              artifacts: { change: { type: "git/change" } },
              stages: [
                { id: "earlier", kind: "agent", outputs: ["change"] },
                {
                  id: "consumer",
                  kind: "agent",
                  inputs: [`${producer}.change`],
                  outputs: ["change"],
                },
                { id: "later", kind: "agent", outputs: ["change"] },
              ],
            },
          }),
        ],
        { loadAgent },
      );
      expect(result.ok).toBe(producer === "earlier");
      if (!result.ok)
        expect(result.error).toMatchObject([
          { path: "/spec/stages/1/inputs/0", code: "input-order" },
        ]);
    });
  }

  it("compiles the built-in dev.issue-to-pr with everything its stages use", async () => {
    const factory = await compileWith();
    const w = factory.get("dev.issue-to-pr");
    expect(w?.pin).toMatchObject({ name: "dev.issue-to-pr", version: 1 });
    expect(w?.pin.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(w?.source.file).toBe("builtin:dev.issue-to-pr@1");
    expect(Object.keys(w?.agents ?? {}).sort()).toEqual(["implement", "plan", "triage"]);
    expect(Object.keys(w?.gates ?? {})).toEqual([
      "protected_paths",
      "diff_limits",
      "secret_scan",
      "tests",
      "fail_to_pass",
      "required_checks",
      "ai_review",
      "post_merge_ci",
    ]);
    expect(Object.keys(w?.approvals ?? {}).sort()).toEqual([
      "plan_review",
      "review",
      "review_high",
    ]);
    expect(Object.keys(w?.runners ?? {})).toEqual(["default"]);
    expect(Object.keys(w?.pools ?? {})).toEqual(["local"]);
    expect(factory.intake).toEqual([
      {
        id: "issues",
        type: "github.issue",
        workflow: "dev.issue-to-pr",
        filter: { label: "factory" },
      },
    ]);
    // Same input, same digests.
    const again = (await compileWith()).get("dev.issue-to-pr");
    expect(again?.pin.digest).toBe(w?.pin.digest);
    expect(again?.configDigest).toBe(w?.configDigest);
  });

  it("applies a repository overlay by extends, and pins the merged definition", async () => {
    const factory = await compileWith([
      wf(".factory/workflows/web.yaml", {
        metadata: { name: "web.issue-to-pr", version: 3 },
        extends: "dev.issue-to-pr@1",
        spec: {
          gates: {
            tests: { run: "pnpm test --run" },
            visual: { kind: "external_check", name: "chromatic", enforcement: "soft_mandatory" },
          },
          stages: [{ id: "implement", gates: { add: ["visual"], remove: ["ai_review"] } }],
          approvals: { review: { timeout: { expire_after: "3d" } } },
        },
      }),
    ]);
    const web = factory.get("web.issue-to-pr");
    const base = factory.get("dev.issue-to-pr");
    expect(web?.source).toEqual({
      file: ".factory/workflows/web.yaml",
      extends: "dev.issue-to-pr@1",
    });
    const implement = web?.definition.spec.stages.find((s) => s.id === "implement");
    expect(implement && "gates" in implement ? implement.gates : []).toEqual([
      "protected_paths",
      "diff_limits",
      "secret_scan",
      "tests",
      "fail_to_pass",
      "required_checks",
      "visual",
    ]);
    expect(web?.gates.tests).toMatchObject({
      kind: "command",
      run: "pnpm test --run",
      enforcement: "hard_mandatory",
    });
    expect(web?.approvals.review?.timeout).toMatchObject({
      expire_after: "3d",
      remind_every: "1d",
    });
    expect(web?.pin.digest).not.toBe(base?.pin.digest);
  });

  it("resolves gates and approval policies from their own files", async () => {
    const factory = await compileWith([
      {
        file: ".factory/gates/secret_scan.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "Gate",
          metadata: { name: "lint" },
          spec: { kind: "command", run: "bun run lint", enforcement: "soft_mandatory" },
        },
      },
      {
        file: ".factory/approvals/quick.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "ApprovalPolicy",
          metadata: { name: "quick" },
          spec: { approvers: { static: ["user:owner"] }, binds_to: "change" },
        },
      },
      wf(".factory/workflows/small.yaml", {
        metadata: { name: "small", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [
            {
              id: "implement",
              kind: "agent",
              agent: "coder",
              outputs: ["change"],
              gates: ["lint"],
            },
            { id: "review", kind: "approval", policy: "quick" },
          ],
        },
      }),
    ]);
    const small = factory.get("small");
    expect(small?.gates.lint).toMatchObject({ run: "bun run lint" });
    expect(small?.approvals.quick?.approvers).toEqual({ static: ["user:owner"] });
    expect(Object.keys(small?.agents ?? {})).toEqual(["coder"]);
  });

  it("names the file and the path of every problem", async () => {
    const result = await compileFactory(
      [
        factoryYaml(),
        runnerYaml,
        wf(".factory/workflows/broken.yaml", {
          metadata: { name: "broken", version: 1 },
          spec: {
            artifacts: { change: { type: "git/change" } },
            stages: [
              {
                id: "implement",
                kind: "agent",
                agent: "ghost",
                outputs: ["change", "notes"],
                gates: ["nope"],
              },
              { id: "review", kind: "approval", policy: "missing", when: "risk.tier ==" },
            ],
          },
        }),
        wf(".factory/workflows/orphan.yaml", {
          metadata: { name: "orphan", version: 1 },
          extends: "nothing@1",
          spec: {},
        }),
        {
          file: ".factory/runners/bad.yaml",
          data: {
            apiVersion: "factory/v1beta1",
            kind: "Runner",
            metadata: { name: "Bad Name" },
            spec: {},
          },
        },
      ],
      {
        loadAgent: (name) =>
          name === "ghost"
            ? { ok: false, error: { code: "not_found", message: "no agents/ghost.md" } }
            : loadAgent(name),
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const found = result.error.map((e) => [e.file, e.path, e.code]);
    expect(found).toEqual(
      expect.arrayContaining([
        [".factory/workflows/broken.yaml", "/spec/stages/0/outputs/1", "unknown-artifact"],
        [".factory/workflows/broken.yaml", "/spec/stages/0/gates/0", "unknown-gate"],
        [".factory/workflows/broken.yaml", "/spec/stages/0/agent", "unknown-agent"],
        [".factory/workflows/broken.yaml", "/spec/stages/1/policy", "unknown-approval"],
        [".factory/workflows/broken.yaml", "/spec/stages/1/when", "cel"],
        [".factory/workflows/orphan.yaml", "/extends", "extends-unresolved"],
        [".factory/runners/bad.yaml", "/metadata/name", "schema"],
      ]),
    );
    expect(result.error.find((e) => e.code === "unknown-agent")?.message).toContain(
      "no agents/ghost.md",
    );
  });

  it("refuses a missing runner while admitting Phase 4 wait stages", async () => {
    const result = await compileFactory(
      [
        factoryYaml({ defaults: {} }),
        wf(".factory/workflows/loop.yaml", {
          metadata: { name: "loopy", version: 1 },
          spec: {
            artifacts: { change: { type: "git/change" } },
            stages: [
              { id: "implement", kind: "agent", outputs: ["change"] },
              { id: "pause", kind: "wait", for: "1h" },
            ],
          },
        }),
      ],
      { loadAgent, builtins: false },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.map((e) => [e.path, e.code])).toEqual([["/spec/stages/0/id", "no-runner"]]);
  });

  it("stores a configuration as bytes whose hash is its digest", async () => {
    const w = (await compileWith()).get("dev.issue-to-pr");
    if (!w) throw new Error("no workflow");
    const { configDigest, ...config } = w;
    const bytes = configBytes(config as RunConfig);
    expect(hashBytes(bytes)).toBe(configDigest);
    expect(configDigestOf(config as RunConfig)).toBe(configDigest);
    expect(parseConfig(bytes, configDigest)).toEqual(w);
    expect(parseConfig(`${bytes} `, configDigest)).toBeUndefined();
  });

  it("reads a .factory directory's YAML documents", () => {
    const root = mkdtempSync(join(tmpdir(), "sf-p1-18-"));
    try {
      mkdirSync(join(root, "runners"));
      mkdirSync(join(root, "agents"));
      writeFileSync(
        join(root, "factory.yaml"),
        "apiVersion: factory/v1beta1\nkind: Factory\nmetadata: { name: x }\nspec: { pools: {}, routing: [] }\n",
      );
      writeFileSync(
        join(root, "runners", "default.yaml"),
        "apiVersion: factory/v1beta1\nkind: Runner\nmetadata: { name: default }\nspec: {}\n",
      );
      writeFileSync(join(root, "agents", "triage.md"), "---\nname: triage\n---\n");
      const read = readFactoryDir(root);
      expect(read.ok && read.value.map((d) => d.file)).toEqual([
        ".factory/factory.yaml",
        ".factory/runners/default.yaml",
      ]);
      writeFileSync(join(root, "runners", "bad.yaml"), "a: [");
      const bad = readFactoryDir(root);
      expect(bad.ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the moved extends merge", () => {
  it("merges stages by id, lists with add/remove, and maps by key", () => {
    const problems: string[] = [];
    const merged = applyOverlay(
      {
        stages: [{ id: "a", kind: "agent", gates: ["x", "y"] }],
        gates: { x: { kind: "command", run: "1" } },
      },
      {
        stages: [{ id: "a", gates: { remove: ["y", "z"], add: ["x"] } }, { id: "b" }],
        gates: { x: { run: "2" }, n: {} },
      },
      (p) => problems.push(p.code),
    );
    expect(merged).toEqual({
      stages: [{ id: "a", kind: "agent", gates: ["x"] }, { id: "b" }],
      gates: { x: { kind: "command", run: "2" }, n: {} },
    });
    expect(problems).toEqual([
      "overlay-remove-missing",
      "overlay-add-duplicate",
      "overlay-incomplete",
      "overlay-incomplete",
    ]);
  });
});

it("raises autonomy settings after overlay resolution and refuses weaker agreement", async () => {
  const floor = {
    min_runs: 20,
    audit_sample: 0.2,
    reverts_14d: 0,
    demote_on: [
      "revert",
      "incident",
      "failed_audit",
      "policy_tightening",
      "audit_backlog",
    ] as const,
    human_agreement: { comparator: ">" as const, value: 0.9 },
    false_positives: 0 as const,
    high_findings: 0 as const,
    audit_backlog_max_age: "1d",
    audit_backlog_max_count: 1,
  };
  const compile = (agreement: string) =>
    compileFactory(
      [
        factoryYaml(),
        runnerYaml,
        wf("overlay.yaml", {
          metadata: { name: "reviewed", version: 1 },
          extends: "dev.issue-to-pr@1",
          spec: {
            autonomy: {
              scope: { tiers: ["low"] },
              mode: "shadow",
              promote_when: { min_runs: 2, reverts_14d: 3, human_agreement: agreement },
              audit_sample: 0.01,
              demote_on: ["revert"],
            },
          },
        }),
      ],
      {
        loadAgent,
        teamPolicy: policyView({
          floors: { autonomy: { ...floor, demote_on: [...floor.demote_on] } },
        }),
      },
    );
  const raised = await compile(">0.9");
  if (!raised.ok) throw Error(JSON.stringify(raised.error));
  const result = raised.value.get("reviewed");
  expect(result?.definition.spec.autonomy).toMatchObject({
    promote_when: { min_runs: 20, reverts_14d: 0 },
    audit_sample: 0.2,
    demote_on: floor.demote_on,
  });
  expect(result?.floors?.length).toBe(4);
  for (const weaker of [">=0.9", ">0.89999999999999999"]) {
    const refused = await compile(weaker);
    expect(refused).toMatchObject({
      ok: false,
      error: expect.arrayContaining([expect.objectContaining({ code: "team_policy_autonomy" })]),
    });
  }
});
