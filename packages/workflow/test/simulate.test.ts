import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type GateScript,
  type ScriptedDecision,
  type SimulationResult,
  scenarioNameErrors,
  simulate,
} from "../src/index.ts";
import { compileWith } from "./fixture.ts";

const workflow = async () => {
  const w = (await compileWith()).get("dev.issue-to-pr");
  if (!w) throw new Error("no workflow");
  return w;
};
const path = (r: SimulationResult) =>
  r.path.map((s) => (s.skipped ? `(${s.stage.id})` : `${s.stage.id}#${s.stage.attempt}`));

/** A width-2 (or partitioned) fanout `generate` with one gate, then review and merge. */
const fanoutWorkflow = async (fanout: Record<string, unknown>) => {
  const factory = await compileWith([
    {
      file: ".factory/workflows/fanout.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "perf.search", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [
            {
              id: "generate",
              kind: "fanout",
              stage: {
                kind: "agent",
                agent: "optimizer",
                permissions: "workspace_write",
                outputs: ["change"],
              },
              gates: ["differential_test"],
              ...fanout,
            },
            { id: "review", kind: "approval", policy: "review" },
            { id: "merge", kind: "effect", effector: "github.merge_pull_request", input: "change" },
          ],
          approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
          gates: {
            differential_test: {
              kind: "command",
              run: "bun diff-test",
              enforcement: "hard_mandatory",
            },
          },
        },
      },
    },
  ]);
  const w = factory.get("perf.search");
  if (!w) throw new Error("no workflow");
  return w;
};

/** A loop whose body is a width-2 fanout: its execution id is the dotted `search.generate`. */
const loopWorkflow = async () => {
  const factory = await compileWith([
    {
      file: ".factory/workflows/search.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "perf.search", version: 1 },
        spec: {
          defaults: { limits: { max_cost_usd: 1, max_hours: 1 } },
          artifacts: { change: { type: "git/change" } },
          gates: {
            diff_limits: {
              kind: "builtin.diff_limits",
              max_files: 10,
              enforcement: "hard_mandatory",
            },
          },
          approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
          stages: [
            {
              id: "search",
              kind: "loop",
              max_iterations: 2,
              until: "search.generation >= 2",
              body: [
                {
                  id: "generate",
                  kind: "fanout",
                  width: 2,
                  share: "blackboard",
                  gates: ["diff_limits"],
                  stage: {
                    kind: "agent",
                    agent: "implement",
                    permissions: "workspace_write",
                    outputs: ["change"],
                  },
                  select: { strategy: "best_by", by: "-diff.lines" },
                },
              ],
            },
          ],
        },
      },
    },
  ]);
  const w = factory.get("perf.search");
  if (!w) throw new Error("no workflow");
  return w;
};

describe("simulate", () => {
  it("walks the stage graph for a scripted scenario without running anything", async () => {
    const result = await simulate(
      await workflow(),
      { title: "Fix the parser", repo: "acme/app" },
      {
        triage: { risk: "medium" },
        gates: ["failed", "satisfied"],
        approvals: {
          review: [
            { decision: "request_changes", comment: "Add a test for whitespace." },
            "approve",
          ],
        },
      },
    );
    expect(result.status).toBe("succeeded");
    expect(path(result)).toEqual([
      "triage#1",
      "plan#1",
      "plan_review#1",
      "implement#1",
      "implement#2",
      "open_pr#1",
      "review#1",
      "implement#3",
      "open_pr#2",
      "review#2",
      "mark_ready#1",
      "merge#1",
      "verify_live#1",
    ]);
    expect(result.actions.map((a) => `${a.kind}:${a.stage}`)).toEqual([
      "approve:plan_review",
      "request_changes:review",
      "approve:review",
    ]);
    const retries = result.events.flatMap((e) =>
      e.type === "stage.retry_scheduled" ? [e.payload.cause] : [],
    );
    expect(retries).toEqual(["gate_failed", "changes_requested"]);
    expect(result.replayMatches).toBe(true);
  });

  it("advances past retry backoff timers for retryable effects and finishes succeeded", async () => {
    const result = await simulate(
      await workflow(),
      { title: "Retry merge", repo: "acme/app" },
      { effects: { "github.merge_pull_request": ["retryable", "ok"] } },
    );
    expect(result.status).toBe("succeeded");
    expect(path(result)).toContain("merge#1");
    expect(path(result)).toContain("verify_live#1");
    const mergeEvents = result.events.filter(
      (e) =>
        (e.type === "effect.failed" || e.type === "effect.succeeded") &&
        e.payload.effect === "github.merge_pull_request",
    );
    expect(mergeEvents.map((e) => e.type)).toEqual(["effect.failed", "effect.succeeded"]);
    expect(result.replayMatches).toBe(true);
  });

  it("stops where a person would have to act that the scenario doesn't cover", async () => {
    const same = { outcome: "failed", gate: "tests", fingerprint: "same" } as const;
    const blocked = await simulate(await workflow(), { title: "x" }, { gates: [same, same] });
    expect([blocked.status, blocked.reason]).toEqual(["blocked", "gate_failed"]);
    const rejected = await simulate(
      await workflow(),
      { title: "x" },
      { approvals: { review: ["reject"] } },
    );
    expect(rejected.status).toBe("rejected");
  });

  it("holds the engine's invariants for any scenario (property)", async () => {
    const w = await workflow();
    const gate = fc.constantFrom<GateScript>("satisfied", "failed", "error", "inconclusive", {
      outcome: "failed",
      gate: "tests",
      fingerprint: "same",
    });
    const decision = fc.constantFrom<ScriptedDecision>("approve", "request_changes", "reject");
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("low", "medium", "high" as const),
        fc.array(gate, { maxLength: 4 }),
        fc.array(decision, { maxLength: 3 }),
        fc.array(decision, { maxLength: 3 }),
        fc.constantFrom(0, 50, 900),
        async (risk, gates, plan, review, lines) => {
          const r = await simulate(
            w,
            { title: "Property" },
            {
              triage: { risk },
              gates,
              approvals: { plan_review: plan, review },
              change: { paths: ["src/a.ts"], linesChanged: lines, filesChanged: 1 },
            },
          );
          expect(r.replayMatches).toBe(true);
          let ended = false;
          const satisfied = new Map<string, string[]>();
          let change: string | undefined;
          for (const e of r.events) {
            if (e.type === "run.status_changed") {
              expect(ended).toBe(false);
              if (
                ["succeeded", "no_op", "rejected", "failed", "expired", "canceled"].includes(
                  e.payload.to,
                )
              )
                ended = true;
              if (["blocked", "awaiting_input", "awaiting_approval"].includes(e.payload.to))
                expect(e.payload.waiting).toBeDefined();
            }
            if (
              e.type === "artifact.recorded" &&
              e.typeVersion === 1 &&
              e.payload.manifest.type === "git/change"
            )
              change = e.payload.manifest.hash;
            if (e.type === "approval.satisfied")
              satisfied.set(
                e.payload.approvalId,
                e.payload.bindsTo.map((b) => b.hash),
              );
            if (e.type === "approval.invalidated") satisfied.delete(e.payload.approvalId);
            // An effector that needs approval acts only on the current change, under an approval bound to it.
            if (e.type === "effect.requested" && e.payload.kind === "effector") {
              expect(e.payload.artifactHash).toBe(change);
              expect(satisfied.get(e.payload.approvalId ?? "")).toContain(change);
            }
          }
          const tier = r.events.flatMap((e) =>
            e.type === "run.risk_classified" ? [e.payload.tier] : [],
          );
          const order = ["low", "medium", "high"];
          for (let i = 1; i < tier.length; i++)
            expect(order.indexOf(tier[i] as string)).toBeGreaterThanOrEqual(
              order.indexOf(tier[i - 1] as string),
            );
          if (tier.at(-1) !== "low" && r.status === "succeeded")
            expect(path(r)).toContain("plan_review#1");
        },
      ),
      { numRuns: 25 },
    );
  }, 60_000);

  it("rejects scenario names that match no stage, effector or gate", async () => {
    const w = await workflow();
    const scenario = {
      approvals: { reveiw: ["reject" as const] },
      agents: { implment: ["submit" as const] },
      effects: { "github.merge": ["fail" as const] },
      gates: [{ outcome: "failed" as const, gate: "no_such_gate" }],
    };
    expect(scenarioNameErrors(w, scenario)).toEqual([
      "approvals.reveiw: no approval stage in this workflow",
      "agents.implment: no agent stage in this workflow",
      "effects.github.merge: no effect stage uses this effector",
      "gates[0].gate: no gate named no_such_gate in this workflow",
    ]);
    await expect(simulate(w, { title: "Typo" }, scenario)).rejects.toThrow(/invalid scenario/);
    expect(
      scenarioNameErrors(w, {
        approvals: { review: ["approve"] },
        agents: { implement: ["submit"] },
        effects: { "github.merge_pull_request": ["ok"] },
      }),
    ).toEqual([]);
  });

  it("rejects branchGates on stages that run no gate pass, and summaries off agent stages", async () => {
    const w = await workflow();
    expect(
      scenarioNameErrors(w, {
        summaries: { review: "Done.", implement: "Done." },
        branchGates: {
          triage: ["failed"],
          review: ["failed"],
          merge: ["failed"],
          verify_live: ["failed"],
          implement: ["failed"],
        },
      }),
    ).toEqual([
      "summaries.review: no agent stage in this workflow",
      "branchGates.triage: no gate pass in this workflow",
      "branchGates.review: no gate pass in this workflow",
      "branchGates.merge: no gate pass in this workflow",
      "branchGates.verify_live: no gate pass in this workflow",
    ]);
  });

  it("validates every gate name a GateScript carries, in gates and branchGates alike", async () => {
    const w = await workflow();
    expect(
      scenarioNameErrors(w, {
        gates: [
          { outcome: "satisfied", advisoryFail: "ai_reveiw" },
          { outcome: "satisfied", metrics: { no_such_gate: { speedup: 1 } } },
          { outcome: "satisfied", judge: { no_such_judge: { result: "pass" } } },
          { outcome: "failed", gate: "toString" },
          {
            outcome: "satisfied",
            advisoryFail: "ai_review",
            metrics: { tests: { count: 1 } },
            judge: { ai_review: { result: "pass" } },
          },
        ],
        branchGates: {
          implement: [{ outcome: "failed", gate: "no_such_gate" }],
        },
      }),
    ).toEqual([
      "gates[0].advisoryFail: no gate named ai_reveiw in this workflow",
      "gates[1].metrics.no_such_gate: no gate named no_such_gate in this workflow",
      "gates[2].judge.no_such_judge: no gate named no_such_judge in this workflow",
      "gates[3].gate: no gate named toString in this workflow",
      "branchGates.implement[0].gate: no gate named no_such_gate in this workflow",
    ]);
  });

  // Issue #384: a meta.improve-shaped workflow, whose first stage is a gate over no input.
  const improve = async () => {
    const factory = await compileWith([
      {
        file: ".factory/workflows/acme.improve.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: "acme.improve", version: 1 },
          spec: {
            artifacts: {
              findings: { type: "meta/findings" },
              proposal: { type: "git/change" },
              eval_report: { type: "meta/eval_report" },
            },
            stages: [
              {
                id: "mine",
                kind: "gate",
                gates: ["mine_ledger"],
                outputs: ["findings"],
                on_fail: "no_op",
              },
              { id: "propose", kind: "agent", inputs: ["mine.findings"], outputs: ["proposal"] },
              {
                id: "evaluate",
                kind: "gate",
                input: "proposal",
                gates: ["replay_eval"],
                outputs: ["eval_report"],
                on_fail: "no_op",
              },
              { id: "approve", kind: "approval", policy: "owners" },
              {
                id: "apply",
                kind: "effect",
                input: "proposal",
                effector: "github.open_pull_request",
              },
            ],
            gates: {
              mine_ledger: { kind: "builtin.ledger_mine", enforcement: "hard_mandatory" },
              replay_eval: { kind: "builtin.replay_eval", enforcement: "hard_mandatory" },
            },
            approvals: {
              owners: {
                approvers: { static: ["user:reviewer"] },
                binds_to: ["proposal", "eval_report"],
              },
            },
          },
        },
      },
    ]);
    const w = factory.get("acme.improve");
    if (!w) throw new Error("no workflow");
    return w;
  };

  it("walks past gate stages that publish their declared outputs", async () => {
    const result = await simulate(
      await improve(),
      { title: "Weekly improvement", repo: "acme/app" },
      {
        gateOutputs: { mine: { findings: { findings: [{ fingerprint: "flaky" }] } } },
        approvals: { approve: ["approve"] },
      },
    );
    expect(path(result)).toEqual(["mine#1", "propose#1", "evaluate#1", "approve#1", "apply#1"]);
    expect(result.status).toBe("succeeded");
    const published = result.events
      .filter((e) => e.type === "artifact.recorded")
      .map(
        (e) =>
          (e.payload as { manifest: { name: string; producedBy: { stage: { id: string } } } })
            .manifest,
      )
      .map((m) => `${m.producedBy.stage.id}.${m.name}`);
    expect(published).toEqual(
      expect.arrayContaining(["mine.findings", "propose.proposal", "evaluate.eval_report"]),
    );
    expect(result.replayMatches).toBe(true);
  });

  it("rejects gateOutputs for a stage that publishes nothing, or an output it doesn't declare", async () => {
    const w = await improve();
    expect(
      scenarioNameErrors(w, { gateOutputs: { propose: {}, mine: { findings: {}, other: {} } } }),
    ).toEqual([
      "gateOutputs.propose: no gate stage with outputs in this workflow",
      "gateOutputs.mine.other: not an output of gate stage mine",
    ]);
  });

  it("accepts scripting the implicit github.revert of a verify_live rollback", async () => {
    const w = await workflow();
    // dev.issue-to-pr's verify_live is on_fail: rollback, with no revert effect stage.
    expect(scenarioNameErrors(w, { effects: { "github.revert": ["fail"] } })).toEqual([]);
  });

  it("bounds fanout branch keys by the canonical branch form and the width", async () => {
    const w = await fanoutWorkflow({ width: 2, select: { strategy: "human" } });
    expect(
      scenarioNameErrors(w, {
        agents: {
          "generate.b0": ["submit"],
          "generate.b01": ["submit"],
          "generate.b3": ["submit"],
          "generate.b99": ["submit"],
          "generate.b2": ["submit"],
          generate: ["submit"],
        },
        summaries: { "generate.b3": "Done.", "generate.b1": "Done." },
        branchGates: {
          generate: ["failed"],
          "generate.b3": ["failed"],
          review: ["failed"],
          "generate.b1": [{ outcome: "failed", gate: "no_such_gate" }],
        },
      }),
    ).toEqual([
      "agents.generate.b0: no agent stage in this workflow",
      "agents.generate.b01: no agent stage in this workflow",
      "agents.generate.b3: no agent stage in this workflow",
      "agents.generate.b99: no agent stage in this workflow",
      "summaries.generate.b3: no agent stage in this workflow",
      "branchGates.generate: no gate pass in this workflow",
      "branchGates.generate.b3: no gate pass in this workflow",
      "branchGates.review: no gate pass in this workflow",
      "branchGates.generate.b1[0].gate: no gate named no_such_gate in this workflow",
    ]);
    // A partitioned fanout's bare id scripts its merge pass.
    const partitioned = await fanoutWorkflow({
      partitions: [
        { id: "solver", paths: ["src/**"] },
        { id: "bench", paths: ["bench/**"] },
      ],
      integrate: { gates: ["differential_test"] },
    });
    expect(
      scenarioNameErrors(partitioned, {
        agents: { "generate.b2": ["submit"], "generate.b3": ["submit"] },
        branchGates: { generate: ["failed"], "generate.b1": ["failed"] },
      }),
    ).toEqual(["agents.generate.b3: no agent stage in this workflow"]);
  });

  it("matches a loop fanout's dotted id literally", async () => {
    const w = await loopWorkflow();
    expect(
      scenarioNameErrors(w, {
        agents: {
          "searchXgenerate.b1": ["submit"],
          "search.generate.b3": ["submit"],
          "search.generate.b1": ["submit"],
        },
        branchGates: { "search.generate.b1": ["failed"] },
      }),
    ).toEqual([
      "agents.searchXgenerate.b1: no agent stage in this workflow",
      "agents.search.generate.b3: no agent stage in this workflow",
    ]);
  });
});
