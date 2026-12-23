/**
 * Issue #384, slice 1: a `gate` stage with no input runs when it declares `outputs`, and publishes
 * them from its gates' labelled reports once its pass clears (`meta.improve`'s `mine`). A stage
 * with no outputs, or with an `llm_judge` gate, stays blocked; a missing or invalid output blocks
 * the stage with `gate_error` and publishes nothing.
 */
import type { ArtifactSchema, StageInstance } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { canonical } from "../src/canonical.ts";
import { configDigestOf } from "../src/compile.ts";
import { GATE_EVIDENCE, gateEvidenceOf } from "../src/gate-evidence.ts";
import { inputlessSubject } from "../src/gate-subject.ts";
import {
  type FactoryDocument,
  type GatePassRunner,
  type GateScript,
  memoryBlobStore,
  memoryStore,
} from "../src/index.ts";
import { outputOf } from "../src/spawn.ts";
import { compileWith, owner, requester, type SetupOptions, setup } from "./fixture.ts";

type Shape = {
  /** The mine stage's gates. Default: the hard-mandatory ledger gate. */
  gates?: string[];
  /** Whether mine declares `findings` (and a later stage reads `mine.findings`). Default: yes. */
  outputs?: boolean;
  onFail?: "block" | "no_op" | "fail";
  schema?: ArtifactSchema;
  sensitivity?: "normal" | "restricted";
};

const workflow = (shape: Shape = {}): FactoryDocument => {
  const outputs = shape.outputs ?? true;
  return {
    file: ".factory/workflows/acme.mine.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "acme.mine", version: 1 },
      spec: {
        artifacts: {
          findings: {
            type: "meta/findings",
            ...(shape.schema ? { schema: shape.schema } : {}),
            ...(shape.sensitivity ? { sensitivity: shape.sensitivity } : {}),
          },
          notes: { type: "doc/markdown" },
        },
        stages: [
          {
            id: "mine",
            kind: "gate",
            gates: shape.gates ?? ["mine_ledger"],
            ...(outputs ? { outputs: ["findings"] } : {}),
            ...(shape.onFail ? { on_fail: shape.onFail } : {}),
          },
          {
            id: "use",
            kind: "agent",
            ...(outputs ? { inputs: ["mine.findings"] } : {}),
            outputs: ["notes"],
          },
        ],
        gates: {
          mine_ledger: { kind: "builtin.ledger_mine", enforcement: "hard_mandatory" },
          tally: { kind: "builtin.ledger_mine", enforcement: "hard_mandatory" },
          style: {
            kind: "builtin.diff_limits",
            max_files: 1,
            max_lines: 1,
            enforcement: "soft_mandatory",
          },
          judge: {
            kind: "llm_judge",
            rubric: "rubrics/code.md",
            model: "openai/*",
            enforcement: "advisory",
          },
        },
      },
    },
  };
};

const FINDINGS = { findings: [{ fingerprint: "flaky-test", occurrences: 6 }] };

async function world(
  shape: Shape = {},
  options: SetupOptions & { gatesByStage?: Record<string, GateScript[]> } = {},
) {
  return setup({
    docs: [workflow(shape)],
    specsFrom: "acme.mine",
    gateOutputs: (stage) => (stage.id === "mine" ? { findings: FINDINGS } : undefined),
    ...options,
  });
}

const mine = (attempt = 1): StageInstance => ({ id: "mine", attempt });

describe("a gate stage with no input (issue #384)", () => {
  it("runs over its stand-in and publishes its declared output for the next stage", async () => {
    const t = await world();
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    const v = await t.view(runId);
    const pass = Object.values(v.passes).find((p) => p.stage.id === "mine");
    expect(pass?.artifactHash).toBe(inputlessSubject(runId, mine()).hash);
    const hash = await t.blobs.put(canonical(FINDINGS), "application/json");
    expect(v.artifacts.findings).toMatchObject({
      hash,
      type: "meta/findings",
      stage: { id: "mine" },
    });
    expect(v.produced?.mine?.findings).toBe(hash);
    expect(v.artifacts.notes?.stage.id).toBe("use");
    expect(v.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("stays blocked when it declares no outputs", async () => {
    const t = await world({ outputs: false });
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({
      kind: "blocked",
      reason: "policy_denied",
      stage: { id: "mine" },
    });
    const details = (await t.events(runId)).map((e) => JSON.stringify(e.payload));
    expect(details.some((d) => d.includes("Gate stage mine has no change to check."))).toBe(true);
  });

  it("stays blocked when one of its gates is an llm_judge", async () => {
    const t = await world({ gates: ["mine_ledger", "judge"] });
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(Object.keys(v.passes)).toHaveLength(0);
    const details = (await t.events(runId)).map((e) => JSON.stringify(e.payload));
    expect(details.some((d) => d.includes("no input for its llm_judge gate judge"))).toBe(true);
  });

  it("derives a fresh stand-in for each attempt and iteration", () => {
    const first = inputlessSubject("r_1", mine(1)).hash;
    expect(inputlessSubject("r_1", mine(1)).hash).toBe(first);
    expect(inputlessSubject("r_1", mine(2)).hash).not.toBe(first);
    expect(inputlessSubject("r_1", { ...mine(1), iteration: 2 }).hash).not.toBe(first);
    expect(inputlessSubject("r_2", mine(1)).hash).not.toBe(first);
  });

  it("ends the run as no_op when its gate fails under on_fail: no_op", async () => {
    const t = await world({ onFail: "no_op" }, { gatesByStage: { mine: ["failed"] } });
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.status).toBe("no_op");
    expect(v.artifacts.findings).toBeUndefined();
  });
});

describe("a gate stage's outputs are checked before it completes", () => {
  async function blocked(t: Awaited<ReturnType<typeof world>>, message: string): Promise<string> {
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "gate_error",
      stage: { id: "mine" },
    });
    expect(v.artifacts.findings).toBeUndefined();
    const events = await t.events(runId);
    // Blocked like an uncleared gate: the stage never completed.
    expect(
      events.some(
        (e) =>
          e.type === "stage.completed" &&
          (e.payload as { stage: StageInstance }).stage.id === "mine",
      ),
    ).toBe(false);
    const details = events.map((e) => JSON.stringify(e.payload));
    expect(details.some((d) => d.includes(message))).toBe(true);
    return runId;
  }

  it("blocks when no passing gate reported the output", async () => {
    const t = await world({}, { gateOutputs: () => undefined });
    await blocked(t, "no passing gate reported its output findings");
  });

  it("blocks when two gates reported the same output", async () => {
    const t = await world(
      { gates: ["mine_ledger", "tally"] },
      {
        gatesByStage: {
          mine: [{ outcome: "satisfied", reportedBy: ["mine_ledger", "tally"] }],
        },
      },
    );
    await blocked(t, "its gates reported findings 2 times");
  });

  it("blocks when the reported blob isn't stored", async () => {
    const blobs = memoryBlobStore();
    const lost = new Set<string>();
    const losing: typeof blobs = {
      ...blobs,
      async put(content, mediaType) {
        const hash = await blobs.put(content, mediaType);
        if (mediaType === "application/json") lost.add(hash);
        return hash;
      },
      get: async (hash) => (lost.has(hash) ? null : blobs.get(hash)),
    };
    const t = await world({}, { blobs: losing });
    await blocked(t, "its output findings isn't stored");
  });

  it("blocks when the output doesn't match its declared schema", async () => {
    const t = await world({
      // CEL binding checks types (not `required`), as it does for an agent's outputs.
      schema: { type: "object", properties: { findings: { type: "integer" } } },
    });
    await blocked(t, "its output findings doesn't match its schema");
  });

  it("requires readable JSON only when the output declares a schema", async () => {
    const huge = { findings: "x".repeat(300 * 1024) };
    const withSchema = await world(
      { schema: { type: "object", properties: { findings: { type: "string" } } } },
      { gateOutputs: (s) => (s.id === "mine" ? { findings: huge } : undefined) },
    );
    await blocked(withSchema, "isn't readable JSON of at most 256 KiB");

    const without = await world(
      {},
      { gateOutputs: (s) => (s.id === "mine" ? { findings: huge } : undefined) },
    );
    const runId = await without.submit({ workflow: "acme.mine" });
    await without.drain();
    const v = await without.view(runId);
    expect(v.artifacts.findings?.sizeBytes).toBeGreaterThan(300 * 1024);
    expect(v.status).toBe("succeeded");
  });

  it("blocks with a clear message when the output would be restricted", async () => {
    const t = await world({ sensitivity: "restricted" });
    await blocked(t, "would be restricted, and only agent stages can produce restricted outputs");
  });
});

describe("a gate stage publishes after a person settles its pass", () => {
  it("publishes once a soft-mandatory failure is waived", async () => {
    const t = await world(
      { gates: ["mine_ledger", "style"] },
      { gatesByStage: { mine: [{ outcome: "failed", gate: "style" }] } },
    );
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "gate_failed" });
    expect(v.artifacts.findings).toBeUndefined();
    const waived = await t.act(
      runId,
      {
        kind: "waive_gate",
        gate: "style",
        artifactHash: inputlessSubject(runId, mine()).hash,
        reason: "The ledger mine changes no files; the limit is moot.",
      },
      owner,
    );
    expect(waived.ok).toBe(true);
    await t.drain();
    const after = await t.view(runId);
    expect(after.artifacts.findings?.stage.id).toBe("mine");
    expect(after.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("publishes the report of the inconclusive gate a person resolved to a pass", async () => {
    const t = await world(
      {},
      {
        gatesByStage: {
          mine: [{ outcome: "inconclusive", gate: "mine_ledger", reportedBy: ["mine_ledger"] }],
        },
      },
    );
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "inconclusive" });
    expect(v.artifacts.findings).toBeUndefined();
    const resolved = await t.act(
      runId,
      {
        kind: "resolve_gate",
        gate: "mine_ledger",
        artifactHash: inputlessSubject(runId, mine()).hash,
        pass: true,
        reason: "Six occurrences in the window clear the threshold.",
      },
      owner,
    );
    expect(resolved.ok).toBe(true);
    await t.drain();
    const after = await t.view(runId);
    expect(after.artifacts.findings?.hash).toBe(
      await t.blobs.put(canonical(FINDINGS), "application/json"),
    );
    expect(after.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("a gate stage publishes after a restart", () => {
  it("publishes once from a pass whose completion the stopped process never reported", async () => {
    const shared = { store: memoryStore(), blobs: memoryBlobStore(), clock: { now: Date.now() } };
    const inner: { gates?: GatePassRunner } = {};
    // Records the pass, then holds until the process stops: its report never reaches the run.
    const holding: GatePassRunner = {
      run: (req, signal) => (inner.gates as GatePassRunner).run(req, signal),
      async runArtifact(req, signal) {
        const result = await (inner.gates?.runArtifact?.(req, signal) as ReturnType<
          GatePassRunner["run"]
        >);
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return result;
      },
    };
    const first = await world({}, { ...shared, scheduler: { gates: holding, pollMs: 5 } });
    inner.gates = first.gates;
    const runId = await first.submit({ workflow: "acme.mine" });
    const stop = new AbortController();
    const running = first.scheduler.run(stop.signal);
    for (let i = 0; i < 400; i++) {
      if ((await first.types(runId)).includes("gate.pass_completed")) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    stop.abort();
    await running;
    expect((await first.view(runId)).artifacts.findings).toBeUndefined();

    const second = await world({}, shared);
    await second.drain();
    const v = await second.view(runId);
    expect(v.artifacts.findings?.stage.id).toBe("mine");
    expect(v.status).toBe("succeeded");
    const recorded = (await second.events(runId)).filter(
      (e) =>
        e.type === "artifact.recorded" &&
        (e.payload as { manifest?: { name?: string } }).manifest?.name === "findings",
    );
    expect(recorded).toHaveLength(1);
    expect((await second.checkLog()).matches).toBe(true);
  });
});

describe("a gate stage over an input", () => {
  it("publishes its output too, derived from the input it checked", async () => {
    const doc: FactoryDocument = {
      file: ".factory/workflows/acme.evaluate.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.evaluate", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" }, report: { type: "meta/eval_report" } },
          stages: [
            { id: "make", kind: "agent", permissions: "workspace_write", outputs: ["change"] },
            {
              id: "evaluate",
              kind: "gate",
              input: "change",
              gates: ["replay"],
              outputs: ["report"],
            },
          ],
          gates: { replay: { kind: "builtin.replay_eval", enforcement: "hard_mandatory" } },
        },
      },
    };
    const t = await setup({
      docs: [doc],
      specsFrom: "acme.evaluate",
      gateOutputs: (s) => (s.id === "evaluate" ? { report: { improved: true } } : undefined),
    });
    const runId = await t.submit({ workflow: "acme.evaluate" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.artifacts.report?.stage.id).toBe("evaluate");
    const manifest = (await t.events(runId))
      .filter((e) => e.type === "artifact.recorded")
      .map((e) => (e.payload as { manifest: { name: string; derivedFrom: string[] } }).manifest)
      .find((m) => m.name === "report");
    expect(manifest?.derivedFrom).toEqual([v.artifacts.change?.hash]);
    expect(v.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });
});

/** A workflow over the acme.mine shape whose stages are `stages`. */
const shaped = (name: string, stages: unknown[]): FactoryDocument => {
  const base = workflow();
  const data = base.data as { metadata: { name: string }; spec: { stages: unknown[] } };
  return {
    file: `.factory/workflows/${name}.yaml`,
    data: { ...data, metadata: { ...data.metadata, name }, spec: { ...data.spec, stages } },
  };
};

const findingsHash = (t: Awaited<ReturnType<typeof world>>) =>
  t.blobs.put(canonical(FINDINGS), "application/json");

describe("a gate stage inside a loop", () => {
  it("publishes its declared output from the loop's body", async () => {
    const doc = shaped("acme.mine_loop", [
      {
        id: "cycle",
        kind: "loop",
        max_iterations: 1,
        until: "true",
        total_budget: { max_cost_usd: 10, max_duration: "1h" },
        body: [
          { id: "mine", kind: "gate", gates: ["mine_ledger"], outputs: ["findings"] },
          { id: "use", kind: "agent", inputs: ["mine.findings"], outputs: ["notes"] },
        ],
      },
    ]);
    const t = await setup({
      docs: [doc],
      specsFrom: "acme.mine_loop",
      gateOutputs: (stage) => (stage.id === "cycle.mine" ? { findings: FINDINGS } : undefined),
    });
    const runId = await t.submit({ workflow: "acme.mine_loop" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.produced?.["cycle.mine"]?.findings).toBe(await findingsHash(t));
    expect(v.produced?.["cycle.use"]?.notes).toBeDefined();
    expect(v.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("two gate stages that publish the same content", () => {
  it("each is its output's producer, so a qualified input names the later one", async () => {
    const doc = shaped("acme.mine_twice", [
      { id: "mine", kind: "gate", gates: ["mine_ledger"], outputs: ["findings"] },
      { id: "again", kind: "gate", gates: ["tally"], outputs: ["findings"] },
      { id: "use", kind: "agent", inputs: ["again.findings"], outputs: ["notes"] },
    ]);
    const t = await setup({
      docs: [doc],
      specsFrom: "acme.mine_twice",
      gateOutputs: (stage) => (stage.id === "use" ? undefined : { findings: FINDINGS }),
    });
    const runId = await t.submit({ workflow: "acme.mine_twice" });
    await t.drain();
    const v = await t.view(runId);
    const hash = await findingsHash(t);
    expect(v.produced?.mine?.findings).toBe(hash);
    expect(v.produced?.again?.findings).toBe(hash);
    const manifests = (await t.events(runId))
      .filter((e) => e.type === "artifact.recorded")
      .map((e) => (e.payload as { manifest: { name: string; supersedes?: string } }).manifest)
      .filter((m) => m.name === "findings");
    // The repeat records a version of its own, superseding nothing: the content is the same.
    expect(manifests).toHaveLength(2);
    expect(manifests[1]?.supersedes).toBeUndefined();
    // `again.findings` names the later stage's version, not the earlier one's.
    expect(outputOf(v, "again.findings")).toMatchObject({ hash, stage: { id: "again" } });
    expect(outputOf(v, "mine.findings")?.hash).toBe(hash);
    expect(v.status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("records no second version when the same stage repeats its own content", async () => {
    const t = await world(
      { gates: ["mine_ledger", "style"] },
      {
        gatesByStage: { mine: [{ outcome: "failed", gate: "style" }] },
      },
    );
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({ kind: "blocked" });
    const waived = await t.act(
      runId,
      {
        kind: "waive_gate",
        gate: "style",
        artifactHash: inputlessSubject(runId, mine()).hash,
        reason: "The ledger mine changes no files; the limit is moot.",
      },
      owner,
    );
    expect(waived.ok).toBe(true);
    await t.drain();
    const recorded = (await t.events(runId)).filter(
      (e) =>
        e.type === "artifact.recorded" &&
        (e.payload as { manifest: { name: string } }).manifest.name === "findings",
    );
    expect(recorded).toHaveLength(1);
  });
});

describe("a gate stage can't output a harness's bookkeeping", () => {
  for (const type of ["harness/transcript", "harness/resume"]) {
    it(`blocks when a config compiled before declares its output as ${type}`, async () => {
      const factory = await compileWith([workflow()]);
      const compiled = factory.get("acme.mine");
      const findings = compiled?.definition.spec.artifacts?.findings;
      if (!findings) throw Error("no findings declaration");
      findings.type = type;
      // A config compiled before the check: valid, digest and all, but never refused.
      const { configDigest: _stale, ...config } = compiled as NonNullable<typeof compiled>;
      (compiled as NonNullable<typeof compiled>).configDigest = configDigestOf(config);
      const t = await world({}, { factory });
      const runId = await t.submit({ workflow: "acme.mine" });
      await t.drain();
      const v = await t.view(runId);
      expect(v.current).toMatchObject({ kind: "blocked", reason: "gate_error" });
      expect(v.artifacts.findings).toBeUndefined();
      const details = (await t.events(runId)).map((e) => JSON.stringify(e.payload));
      expect(details.some((d) => d.includes("isn't a declared artifact a gate can output"))).toBe(
        true,
      );
    });
  }
});

describe("a gate result that arrives after its run ended", () => {
  it("is not recorded, and brings back none of the run's gate evidence", async () => {
    // Nothing reports the output: the run blocks at its gate stage, its pass still known.
    const t = await world({}, { gateOutputs: () => undefined });
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    expect((await t.view(runId)).current).toMatchObject({ kind: "blocked" });
    const late = (await t.events(runId)).find((e) => e.type === "gate.result_recorded");
    if (!late) throw Error("no gate result");
    expect((await t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    const before = (await t.events(runId)).length;

    const payload = late.payload as Record<string, unknown>;
    const recorded = await t.engine.recordGateEvents(runId, [
      {
        key: `${String(payload.passId)}:late`,
        type: "gate.result_recorded",
        payload: {
          ...payload,
          evidence: [{ hash: await findingsHash(t), kind: "report", label: "findings" }],
        },
      },
    ]);
    expect(recorded.ok).toBe(true);
    expect((await t.events(runId)).length).toBe(before);
    const views = (await t.engine.core.projections(`run:${runId}`)) as Record<string, unknown>;
    expect(gateEvidenceOf(views[GATE_EVIDENCE], runId)).toBeUndefined();
    expect((await t.view(runId)).status).toBe("canceled");
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("a gate stage over a restricted change", () => {
  const evaluate = (outputs: boolean): FactoryDocument => ({
    file: ".factory/workflows/acme.secret.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "acme.secret", version: 1 },
      spec: {
        artifacts: {
          change: { type: "git/change", sensitivity: "restricted" },
          report: { type: "meta/eval_report" },
        },
        stages: [
          { id: "make", kind: "agent", permissions: "workspace_write", outputs: ["change"] },
          {
            id: "evaluate",
            kind: "gate",
            input: "change",
            gates: ["replay"],
            ...(outputs ? { outputs: ["report"] } : {}),
          },
        ],
        gates: { replay: { kind: "builtin.replay_eval", enforcement: "hard_mandatory" } },
      },
    },
  });
  const run = async (outputs: boolean, restrictedArtifacts: boolean) => {
    const t = await setup({
      docs: [evaluate(outputs)],
      specsFrom: "acme.secret",
      engine: { restrictedArtifacts },
      gateOutputs: (s) => (s.id === "evaluate" ? { report: { improved: true } } : undefined),
    });
    const runId = await t.submit({ workflow: "acme.secret" });
    await t.drain();
    return { t, runId, v: await t.view(runId) };
  };

  for (const restrictedArtifacts of [true, false])
    it(`blocks before publishing outputs (restrictedArtifacts: ${restrictedArtifacts})`, async () => {
      const { t, runId, v } = await run(true, restrictedArtifacts);
      expect(Object.values(v.passes).find((p) => p.stage.id === "evaluate")).toBeDefined();
      expect(v.current).toMatchObject({
        kind: "blocked",
        reason: "gate_error",
        stage: { id: "evaluate" },
      });
      expect(v.artifacts.report).toBeUndefined();
      const events = await t.events(runId);
      expect(
        events.some(
          (e) =>
            e.type === "stage.completed" &&
            (e.payload as { stage: StageInstance }).stage.id === "evaluate",
        ),
      ).toBe(false);
      const details = events.map((e) => JSON.stringify(e.payload));
      expect(details.some((d) => d.includes("the version it checked is restricted"))).toBe(true);
      expect((await t.checkLog()).matches).toBe(true);
    });

  it("completes as before when the stage declares no outputs", async () => {
    const { v } = await run(false, true);
    expect(v.current).not.toMatchObject({ kind: "blocked", reason: "gate_error" });
    expect(Object.values(v.passes).find((p) => p.stage.id === "evaluate")?.outcome).toBeDefined();
  });
});

describe("a gate result that arrives after its pass completed", () => {
  it("is ignored while the run is still active, so the stage doesn't publish it", async () => {
    // Nothing reports the output: the pass completes and the stage blocks, the run still active.
    const t = await world({}, { gateOutputs: () => undefined });
    const runId = await t.submit({ workflow: "acme.mine" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "gate_error" });
    const pass = Object.values(v.passes).find((p) => p.stage.id === "mine");
    expect(pass?.outcome).toBe("satisfied");
    const late = (await t.events(runId)).find((e) => e.type === "gate.result_recorded");
    if (!late || !pass) throw Error("no completed pass");
    const before = (await t.events(runId)).length;

    const payload = late.payload as Record<string, unknown>;
    const recorded = await t.engine.recordGateEvents(runId, [
      {
        key: `${pass.passId}:after-completion`,
        type: "gate.result_recorded",
        payload: {
          ...payload,
          result: "fail",
          fingerprint: "late",
          evidence: [{ hash: await findingsHash(t), kind: "report", label: "findings" }],
        },
      },
    ]);
    expect(recorded.ok).toBe(true);
    expect((await t.events(runId)).length).toBe(before);
    const after = await t.view(runId);
    expect(after.passes[pass.passId]?.results).toEqual(pass.results);
    const views = (await t.engine.core.projections(`run:${runId}`)) as Record<string, unknown>;
    expect(gateEvidenceOf(views[GATE_EVIDENCE], runId)?.[pass.passId] ?? {}).toEqual({});
    expect((await t.checkLog()).matches).toBe(true);
  });
});
