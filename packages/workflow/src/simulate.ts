/**
 * `simulate`: walk a compiled workflow for a work item and a scripted scenario without running
 * anything. The real engine, scheduler and coordinator run over an in-memory store with a fake
 * clock, and every interface they hand work to follows the scenario (scripted.ts): what triage
 * says, how each gate pass ends, what each reviewer decides, how each effect goes. The result is
 * the stage path and the catalog events a real run would record.
 *
 * ```ts
 * simulate(workflow, { title: "Fix the parser", repo: "acme/app" }, {
 *   triage: { risk: "medium" },
 *   gates: ["failed", "satisfied"],
 *   approvals: { review: [{ decision: "request_changes", comment: "Add a test." }, "approve"] },
 * });
 * ```
 *
 * A fanout (P2-37) is scripted per branch: `agents["generate.b2"]`, `branchGates["generate.b2"]`
 * (its passes, with the metrics and judge verdicts selection reads), `integrations` for a
 * partitioned fanout's merges, and `answers` for a person's pick (`"b2"`).
 */
import type {
  FactoryEvent,
  Principal,
  RunStatus,
  StageInstance,
  StageKind,
} from "@agentrail/contracts";
import { type ChangeStats, NO_CHANGE } from "./cel.ts";
import type { CompiledFactory, CompiledWorkflow } from "./compile.ts";
import type {
  BudgetPolicy,
  CostEstimator,
  TeamPolicyView,
  TriageResult,
  WorkItemRequest,
} from "./contract.ts";
import { createCoordinator } from "./coordinator.ts";
import type { EngineApprovalPolicies } from "./decide.ts";
import { workflowEngine } from "./engine.ts";
import { BRANCH, mergedGates, passGatesOf, widthOf } from "./fanout.ts";
import { executionStages } from "./loop.ts";
import { memoryStore } from "./memory-store.ts";
import { type ObserverScript, scriptedObserver } from "./observe.ts";
import { replayStore } from "./replay.ts";
import { createScheduler } from "./scheduler.ts";
import {
  type AgentScript,
  type EffectScript,
  type GateScript,
  type IntegrateScript,
  type ScriptedExecutorOptions,
  type ScriptedGatesOptions,
  SIMULATED,
  scriptedEffectors,
  scriptedExecutor,
  scriptedGates,
  scriptedIntegrator,
} from "./scripted.ts";
import { memoryBlobStore, simpleApprovalPolicies, simpleBudgetPolicy } from "./simple.ts";
import { TERMINAL } from "./state.ts";

export type ScriptedDecision =
  | "approve"
  | "request_changes"
  | "reject"
  | { decision: "approve" | "request_changes" | "reject"; comment?: string };

export type Scenario = {
  benchPlacement?: import("@agentrail/gates").BenchPlacement;
  /** What triage answers. Default: a low-risk bugfix. */
  triage?: Partial<TriageResult>;
  /** Per agent stage id, one entry per attempt. Missing entries submit. */
  agents?: Record<string, AgentScript[]>;
  estimateUsage?: ScriptedExecutorOptions["estimateUsage"];
  replayGate?: ScriptedGatesOptions["replayGate"];
  /** Gate passes, in order. Missing entries are satisfied. */
  gates?: GateScript[];
  /**
   * Gate passes per stage, in order: `<stage id>.<branch>` for a fanout's branch, the stage id
   * for its merge. Taken before `gates`, which parallel branches would reach in any order.
   */
  branchGates?: Record<string, GateScript[]>;
  /**
   * What each gate stage that declares outputs publishes, by stage id then output name (issue
   * #384). Missing outputs publish an empty JSON object, so the run walks on past the stage.
   */
  gateOutputs?: Record<string, Record<string, unknown>>;
  /** A partitioned fanout's merges, in order. Missing entries merge cleanly. */
  integrations?: IntegrateScript[];
  /** What each attempt says it did, per agent stage or `<stage id>.<branch>`. */
  summaries?: Record<string, string>;
  /** Per approval stage id, one decision per approval it opens. Missing entries approve. */
  approvals?: Record<string, ScriptedDecision[]>;
  /** Answers to the agent's questions, in order. */
  answers?: string[];
  /** Per effector, one entry per try. Missing entries succeed. */
  effects?: Record<string, EffectScript[]>;
  /** What the change touches (risk rules read it). */
  change?: ChangeStats;
  /**
   * The approval policies to use. Default: the reviewer approves; exclusions as declared. Pass
   * @agentrail/approvals' `approvalPolicies()` to simulate what the live engine enforces.
   */
  policies?: EngineApprovalPolicies;
  /** The budget policy. Default: a stand-in; pass @agentrail/budgets' `budgetPolicy()`. */
  budget?: BudgetPolicy;
  /** Policy snapshot used to compile this workflow, if any. */
  teamPolicy?: TeamPolicyView;
  /**
   * What the forge shows after the merge: the merge queue, `verify_live`'s checks, the revert
   * pull request. Default: merged, checks pass, no revert.
   */
  observer?: ObserverScript;
};

export type SimulationStep = { stage: StageInstance; kind?: StageKind; skipped?: string };

export type SimulationResult = {
  runId: string;
  status: RunStatus;
  reason?: string;
  /** Stages in the order they started or were skipped. */
  path: SimulationStep[];
  /** The run's catalog events, in log order. */
  events: FactoryEvent[];
  /** What each scripted person did. */
  actions: { kind: string; stage?: string; detail?: string }[];
  /** Whether folding the log from scratch gives the stored projections. */
  replayMatches: boolean;
};

const START = Date.parse("2026-01-05T09:00:00.000Z");

/**
 * The scenario names that match nothing in the workflow: an approval key that is no approval
 * stage, an agent or summary key that is no agent or fanout stage (a fanout branch is
 * `<stage id>.b<n>`, canonical and within the fanout's width), a branch-gate key whose stage
 * runs no gate pass, an effect key that is no effector an effect stage names (or the implicit
 * `github.revert` of a `verify_live` rollback), and a gate entry naming a gate the workflow
 * does not resolve. A name that matches nothing is never read, so the default (approve,
 * submit, succeed, pass) would silently stand in for the scripted failure.
 */
export function scenarioNameErrors(workflow: CompiledWorkflow, scenario: Scenario): string[] {
  const specStages = workflow.definition.spec.stages;
  const stages = executionStages(specStages);
  const ids = (kind: string) => new Set(stages.filter((s) => s.kind === kind).map((s) => s.id));
  const agentIds = new Set([...ids("agent"), ...ids("fanout")]);
  const fanouts = stages.flatMap((s) => (s.kind === "fanout" ? [s] : []));
  // The fanout branch a key names, matched literally: a loop fanout's id is dotted
  // (`search.generate`), so no pattern is built from it.
  const branchOf = (key: string) => {
    for (const fanout of fanouts) {
      if (!key.startsWith(`${fanout.id}.`)) continue;
      const branch = key.slice(fanout.id.length + 1);
      if (BRANCH.test(branch) && Number(branch.slice(1)) <= widthOf(fanout))
        return { fanout, branch };
    }
    return undefined;
  };
  const agentKey = (key: string) => agentIds.has(key) || branchOf(key) !== undefined;
  const gatePassKey = (key: string) => {
    const branch = branchOf(key);
    if (branch)
      return (
        passGatesOf(specStages, { id: branch.fanout.id, attempt: 1, branch: branch.branch })
          .length > 0
      );
    const stage = stages.find((s) => s.id === key);
    if (!stage) return false;
    // A bare fanout id scripts its merge pass, which only a partitioned fanout runs.
    if (stage.kind === "fanout")
      return stage.partitions !== undefined && mergedGates(stage).length > 0;
    return passGatesOf(specStages, { id: key, attempt: 1 }).length > 0;
  };
  const errors: string[] = [];
  // A gate stage's published outputs (issue #384): only the outputs a gate stage declares.
  for (const [key, outputs] of Object.entries(scenario.gateOutputs ?? {})) {
    const stage = stages.find((s) => s.id === key);
    if (stage?.kind !== "gate" || !stage.outputs?.length) {
      errors.push(`gateOutputs.${key}: no gate stage with outputs in this workflow`);
      continue;
    }
    for (const name of Object.keys(outputs))
      if (!stage.outputs.includes(name))
        errors.push(`gateOutputs.${key}.${name}: not an output of gate stage ${key}`);
  }
  const check = (
    field: string,
    keys: string[] | undefined,
    known: (key: string) => boolean,
    what: string,
  ) => {
    for (const key of keys ?? [])
      if (!known(key)) errors.push(`${field}.${key}: no ${what} in this workflow`);
  };
  check(
    "approvals",
    Object.keys(scenario.approvals ?? {}),
    (key) => ids("approval").has(key),
    "approval stage",
  );
  check("agents", Object.keys(scenario.agents ?? {}), agentKey, "agent stage");
  check("summaries", Object.keys(scenario.summaries ?? {}), agentKey, "agent stage");
  check("branchGates", Object.keys(scenario.branchGates ?? {}), gatePassKey, "gate pass");
  const effectors = new Set(
    stages.flatMap((s) => (s.kind === "effect" ? [s.effector as string] : [])),
  );
  // A `verify_live` stage that doesn't block on failure rolls back through an implicit
  // `github.revert` effect, with no effect stage declaring it (decide/live-effects.ts).
  if (stages.some((s) => s.kind === "verify_live" && s.on_fail !== "block"))
    effectors.add("github.revert");
  for (const key of Object.keys(scenario.effects ?? {}))
    if (!effectors.has(key)) errors.push(`effects.${key}: no effect stage uses this effector`);
  const gateName = (field: string, name: string | undefined) => {
    if (name !== undefined && !Object.hasOwn(workflow.gates, name))
      errors.push(`${field}: no gate named ${name} in this workflow`);
  };
  const gateScripts = (field: string, scripts: GateScript[] | undefined) => {
    (scripts ?? []).forEach((g, i) => {
      if (typeof g === "string") return;
      gateName(`${field}[${i}].gate`, g.gate);
      gateName(`${field}[${i}].advisoryFail`, g.advisoryFail);
      for (const name of Object.keys(g.metrics ?? {}))
        gateName(`${field}[${i}].metrics.${name}`, name);
      for (const name of Object.keys(g.judge ?? {})) gateName(`${field}[${i}].judge.${name}`, name);
    });
  };
  gateScripts("gates", scenario.gates);
  for (const [key, scripts] of Object.entries(scenario.branchGates ?? {}))
    gateScripts(`branchGates.${key}`, scripts);
  return errors;
}

export async function simulate(
  workflow: CompiledWorkflow,
  input: {
    title: string;
    body?: string;
    repo?: string;
    baseSha?: string;
    labels?: string[];
    params?: Record<string, unknown>;
    requester?: Principal;
    source?: Omit<WorkItemRequest["source"], "deliveryId">;
  },
  scenario: Scenario = {},
): Promise<SimulationResult> {
  const nameErrors = scenarioNameErrors(workflow, scenario);
  if (nameErrors.length > 0)
    throw new Error(`simulate: invalid scenario: ${nameErrors.join("; ")}`);
  let now = START;
  const clock = () => now;
  const blobs = memoryBlobStore();
  const effectors = scriptedEffectors(scenario.effects ?? {});
  const engine = workflowEngine({
    store: memoryStore(),
    node: "simulate",
    blobs,
    approvals:
      scenario.policies ??
      simpleApprovalPolicies({ approvers: [SIMULATED.reviewer, SIMULATED.secondReviewer] }),
    budget: scenario.budget ?? simpleBudgetPolicy(),
    ...(scenario.teamPolicy ? { teamPolicy: { view: () => scenario.teamPolicy } } : {}),
    effectors,
    identity: { owner: SIMULATED.owner, agent: SIMULATED.agent, overrideActors: [SIMULATED.owner] },
    describeChange: async () => scenario.change ?? NO_CHANGE,
    clock,
    // Core's holds and lease deadlines run on the monotonic clock: the simulated one here.
    core: { monotonic: clock },
  });
  const scheduler = createScheduler({
    engine,
    executor: scriptedExecutor({
      blobs,
      ...(scenario.agents ? { script: scenario.agents } : {}),
      ...(scenario.triage ? { triage: scenario.triage } : {}),
      ...(scenario.summaries ? { summaries: scenario.summaries } : {}),
      ...(scenario.estimateUsage ? { estimateUsage: scenario.estimateUsage } : {}),
    }),
    ...(scenario.benchPlacement && { benchPlacement: scenario.benchPlacement }),
    integrator: scriptedIntegrator(scenario.integrations),
    gates: scriptedGates({
      blobs,
      ...(scenario.gates ? { script: scenario.gates } : {}),
      ...(scenario.branchGates ? { byStage: scenario.branchGates } : {}),
      ...(scenario.replayGate ? { replayGate: scenario.replayGate } : {}),
      specs: workflow.gates,
      outputs: (stage) => {
        const st = executionStages(workflow.definition.spec.stages).find((s) => s.id === stage.id);
        if (st?.kind !== "gate" || !st.outputs?.length) return undefined;
        const given = scenario.gateOutputs?.[stage.id] ?? {};
        return Object.fromEntries(
          st.outputs.map((o) => [o, Object.hasOwn(given, o) ? given[o] : {}]),
        );
      },
      record: (runId, facts) => engine.recordGateEvents(runId, facts),
    }),
    effectors,
    observer: scriptedObserver(scenario.observer),
    resolveRepo: async () => ({
      ok: true,
      value: {
        cloneUrl: "https://github.example/acme/app.git",
        baseRef: "main",
        baseSha: input.baseSha ?? "0".repeat(40),
      },
    }),
    workerId: "simulate",
  });
  const factory: CompiledFactory = { workflows: [workflow], intake: [], get: () => workflow };
  const estimator: CostEstimator = {
    estimate: () => ({
      usd: { low: 0, expected: 0, high: 0 },
      minutes: { low: 0, expected: 0, high: 0 },
      basis: { kind: "prices", note: "simulated" },
      byStage: [],
    }),
  };
  const coordinator = createCoordinator({ engine, factory, estimator, scheduler });
  const requester = input.requester ?? SIMULATED.requester;
  const submitted = await coordinator.submitWorkItem({
    source: { ...(input.source ?? { type: "web" }), deliveryId: "simulate-1" },
    title: input.title,
    ...(input.body === undefined ? {} : { body: input.body }),
    requester,
    repo: input.repo ?? "acme/app",
    ...(input.labels ? { labels: input.labels } : {}),
    ...(input.params ? { params: input.params } : {}),
    workflow: `${workflow.pin.name}@${workflow.pin.version}`,
    dedupeKey: "simulate",
  });
  if (!submitted.ok) throw new Error(`simulate: ${submitted.error.message}`);
  const runId = submitted.value.runId;
  const actions: SimulationResult["actions"] = [];
  const decisions = new Map<string, number>();
  const answers = [...(scenario.answers ?? [])];
  let n = 0;
  for (let round = 0; round < 200; round++) {
    now += 1000;
    await scheduler.drain();
    const v = await engine.view(runId);
    if (!v || TERMINAL.has(v.status)) break;
    const cur = v.current;
    const key = `simulate-${++n}`;
    if (cur.kind === "approval" && cur.approvalId) {
      const a = v.approvals[cur.approvalId];
      if (!a) break;
      const count = decisions.get(cur.stage.id) ?? 0;
      decisions.set(cur.stage.id, count + 1);
      const raw = scenario.approvals?.[cur.stage.id]?.[count] ?? "approve";
      const step = typeof raw === "string" ? { decision: raw } : raw;
      // A policy with `require.reason` takes no approval without one.
      const reason = workflow.approvals[a.policy]?.require?.reason === true;
      const comment =
        step.comment ??
        (step.decision !== "approve"
          ? "Please revise."
          : reason
            ? "Approved in the simulation."
            : undefined);
      // The next eligible person who hasn't decided yet.
      const decided = (p: Principal) =>
        a.decisions.some((d) => d.actor.kind === p.kind && d.actor.id === p.id);
      const actor = a.quorum
        .flatMap((q) => q.eligible ?? [])
        .find((p) => p.kind === "user" && !decided(p));
      if (!actor) break;
      const r = await coordinator.act(
        runId,
        {
          kind: "decide",
          approvalId: a.approvalId,
          decision: step.decision,
          bindsTo: a.bindsTo,
          ...(comment ? { comment } : {}),
        },
        actor,
        key,
      );
      actions.push({
        kind: step.decision,
        stage: cur.stage.id,
        ...(r.ok ? {} : { detail: r.error.code }),
      });
      if (!r.ok) break;
    } else if (cur.kind === "question") {
      const text = answers.shift() ?? "Go ahead with the most likely reading.";
      const r = await coordinator.act(
        runId,
        { kind: "answer", questionId: cur.questionId, text },
        requester,
        key,
      );
      actions.push({
        kind: "answer",
        stage: cur.stage.id,
        ...(r.ok ? {} : { detail: r.error.code }),
      });
      if (!r.ok) break;
    } else if (cur.kind === "inconclusive") {
      const pass = v.passes[cur.passId];
      const gate = Object.entries(pass?.results ?? {}).find(
        ([, r]) => r.result === "inconclusive",
      )?.[0];
      if (!pass || !gate) break;
      const r = await coordinator.act(
        runId,
        {
          kind: "resolve_gate",
          gate,
          artifactHash: pass.artifactHash,
          pass: true,
          reason: "Checked by hand in the simulation.",
        },
        SIMULATED.owner,
        key,
      );
      actions.push({
        kind: "resolve_gate",
        stage: cur.stage.id,
        ...(r.ok ? {} : { detail: r.error.code }),
      });
      if (!r.ok) break;
    } else if (cur.kind !== "blocked") {
      const nextDue = Object.values(v.timers)
        .filter((t) => t.open)
        .map((t) => Date.parse(t.fireAt))
        .filter((at) => Number.isFinite(at) && at > now)
        .sort((a, b) => a - b)[0];
      if (nextDue === undefined) break;
      const polling =
        cur.kind === "live" ||
        cur.kind === "rollback" ||
        (cur.kind === "effect" && cur.queued !== undefined);
      const target = polling ? Math.min(nextDue, now + 30_000) : nextDue;
      now = Math.max(now, target - 1000);
    } else break;
  }
  const v = await engine.view(runId);
  const events = (await engine.core.history()).filter(
    (e) => e.stream === `run:${runId}`,
  ) as FactoryEvent[];
  const path: SimulationStep[] = [];
  for (const e of events) {
    if (e.type === "stage.started") path.push({ stage: e.payload.stage, kind: e.payload.kind });
    if (e.type === "stage.skipped")
      path.push({
        stage: e.payload.stage,
        ...(e.payload.kind ? { kind: e.payload.kind } : {}),
        skipped: e.payload.reason,
      });
  }
  return {
    runId,
    status: v?.status ?? "queued",
    ...(v?.reason === undefined ? {} : { reason: v.reason }),
    path,
    events,
    actions,
    replayMatches: (await replayStore(engine)).matches,
  };
}
