/**
 * The `gateEvidence` global projection (issue #384): the labelled report evidence each gate
 * recorded, by run, pass, gate and label, which a gate stage that declares outputs publishes from.
 * Global, like `resolutions`, so a store written before it existed both decides and replays the
 * same; a run's entry goes when the run ends.
 */
import type { EventEnvelope } from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonical } from "../src/canonical.ts";
import {
  EMPTY_GATE_EVIDENCE,
  GATE_EVIDENCE,
  type GateEvidenceState,
  gateEvidenceOf,
  gateEvidenceProjection,
  reduceGateEvidence,
} from "../src/gate-evidence.ts";
import { type FactoryDocument, memoryBlobStore, memoryStore } from "../src/index.ts";
import { setup } from "./fixture.ts";

const H = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

let seq = 0;
function result(
  gate: string,
  result: "pass" | "fail" | "inconclusive" | "error",
  evidence: { hash: string; kind: string; label?: string | undefined }[],
  passId = "r_1:mine:1:pass1",
  runId = "r_1",
): EventEnvelope {
  seq++;
  return {
    id: `n:${seq}`,
    type: "gate.result_recorded",
    stream: `run:${runId}`,
    payload: { runId, passId, gate, result, evidence, stage: { id: "mine", attempt: 1 } },
  } as unknown as EventEnvelope;
}

const status = (to: string, runId = "r_1"): EventEnvelope =>
  ({
    id: `n:${++seq}`,
    type: "run.status_changed",
    stream: `run:${runId}`,
    payload: { runId, from: "running", to },
  }) as unknown as EventEnvelope;

const fold = (events: EventEnvelope[]) =>
  events.reduce<GateEvidenceState>(
    (s, e) => (gateEvidenceProjection.appliesTo(e) ? reduceGateEvidence(s, e) : s),
    EMPTY_GATE_EVIDENCE,
  );

describe("the gateEvidence fold", () => {
  it("keeps labelled report evidence for every result, by run, pass, gate and label", () => {
    const state = fold([
      result("mine_ledger", "inconclusive", [
        { hash: H(1), kind: "report", label: "findings" },
        { hash: H(2), kind: "log", label: "findings" },
        { hash: H(3), kind: "report" },
      ]),
      result("style", "fail", [{ hash: H(4), kind: "report", label: "notes" }]),
    ]);
    expect(gateEvidenceOf(state, "r_1")).toEqual({
      "r_1:mine:1:pass1": {
        mine_ledger: { findings: [{ hash: H(1) }] },
        style: { notes: [{ hash: H(4) }] },
      },
    });
  });

  it("lets a gate's later result in the pass replace what it reported", () => {
    const state = fold([
      result("mine_ledger", "error", [{ hash: H(1), kind: "report", label: "findings" }]),
      result("mine_ledger", "pass", []),
    ]);
    expect(gateEvidenceOf(state, "r_1")?.["r_1:mine:1:pass1"]).toEqual({});
  });

  it("drops a run once it ends, and leaves the book alone otherwise", () => {
    const kept = fold([result("g", "pass", [{ hash: H(1), kind: "report", label: "x" }])]);
    expect(gateEvidenceProjection.appliesTo(status("running"))).toBe(false);
    expect(reduceGateEvidence(kept, status("blocked"))).toBe(kept);
    expect(reduceGateEvidence(kept, status("succeeded"))).toEqual({});
    const other = result("h", "pass", [{ hash: H(2), kind: "report" }]);
    expect(reduceGateEvidence(kept, other)).toBe(kept);
  });

  it("keeps only labels an output can have, as own keys, whatever an old log spells", () => {
    const run = "constructor";
    const passId = `${run}:mine:1:pass1`;
    const state = fold([
      result(
        "constructor",
        "pass",
        [
          { hash: H(1), kind: "report", label: "constructor" },
          { hash: H(2), kind: "report", label: "__proto__" },
          { hash: H(3), kind: "report", label: "toString" },
          { hash: H(4), kind: "report", label: "Findings report" },
          { hash: H(5), kind: "report", label: "hasOwnProperty" },
        ],
        passId,
        run,
      ),
      result(
        "__proto__",
        "pass",
        [{ hash: H(6), kind: "report", label: "__proto__" }],
        passId,
        run,
      ),
    ]);
    const byGate = gateEvidenceOf(state, run)?.[passId];
    expect(byGate).toEqual({ constructor: { constructor: [{ hash: H(1) }] } });
    expect(Object.hasOwn(byGate?.constructor ?? {}, "constructor")).toBe(true);
    expect(Object.getPrototypeOf(byGate?.constructor)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
    // Nothing inherited reads as a run, pass or label.
    expect(gateEvidenceOf(EMPTY_GATE_EVIDENCE, "constructor")).toBeUndefined();
    expect(gateEvidenceOf(state, "toString")).toBeUndefined();
  });

  it("holds exactly the last result's labelled reports of each gate (property)", () => {
    const ref = fc.record({
      hash: fc.integer({ min: 1, max: 6 }).map(H),
      kind: fc.constantFrom("report", "log"),
      label: fc.option(fc.constantFrom("findings", "eval_report"), { nil: undefined }),
    });
    const step = fc.record({
      gate: fc.constantFrom("a", "b", "c"),
      result: fc.constantFrom("pass", "fail", "inconclusive", "error") as fc.Arbitrary<
        "pass" | "fail" | "inconclusive" | "error"
      >,
      evidence: fc.array(ref, { maxLength: 4 }),
    });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
        const state = fold(steps.map((s) => result(s.gate, s.result, s.evidence)));
        const last = new Map(steps.map((s) => [s.gate, s]));
        const want: Record<string, Record<string, { hash: string }[]>> = {};
        for (const [gate, s] of last) {
          const byLabel: Record<string, { hash: string }[]> = {};
          for (const e of s.evidence)
            if (e.kind === "report" && e.label)
              byLabel[e.label] = [...(byLabel[e.label] ?? []), { hash: e.hash }];
          if (Object.keys(byLabel).length > 0) want[gate] = byLabel;
        }
        expect(gateEvidenceOf(state, "r_1")?.["r_1:mine:1:pass1"] ?? {}).toEqual(want);
      }),
    );
  });
});

const ROW = JSON.stringify([GATE_EVIDENCE]);
const MARKER = `projection-version:${GATE_EVIDENCE}`;

/** The store as an engine from before this projection existed wrote it: no row, no marker. */
function beforeTheGateEvidence(store: EventStore): EventStore {
  const hidden = (bucket: string, key: string) =>
    (bucket === "projection" && key === ROW) || (bucket === "clock" && key === MARKER);
  return {
    transaction: (work) =>
      store.transaction((tx) => {
        const old: StoreTransaction = {
          ...tx,
          get: (bucket, key) =>
            hidden(bucket, key) ? Promise.resolve(undefined) : tx.get(bucket, key),
          put: (bucket, key, value) =>
            hidden(bucket, key) ? Promise.resolve() : tx.put(bucket, key, value),
          projectionRows: async () => (await tx.projectionRows()).filter((r) => r.key !== ROW),
        };
        return work(old);
      }),
    close: () => store.close(),
  };
}

describe("gateEvidence on a pre-upgrade store", () => {
  it("folds the labelled evidence an older engine recorded, and replays with no drift", async () => {
    const store = memoryStore();
    const blobs = memoryBlobStore();
    const report = () => ({ report: { checked: true } });
    const old = await setup({ store: beforeTheGateEvidence(store), blobs, gateOutputs: report });
    const runId = await old.submit();
    await old.drain();
    expect((await old.view(runId)).status).toBe("awaiting_approval");

    const now = await setup({ store, blobs });
    const views = (await now.engine.core.projections(`run:${runId}`)) as Record<string, unknown>;
    const byPass = gateEvidenceOf(views[GATE_EVIDENCE], runId) ?? {};
    const labels = Object.values(byPass).flatMap((byGate) =>
      Object.values(byGate).flatMap((byLabel) => Object.keys(byLabel)),
    );
    expect(labels).toContain("report");
    expect((await now.checkLog()).matches).toBe(true);
  });
});

/** One inputless gate stage with three hard-mandatory gates, any of which may report. */
const reporting: FactoryDocument = {
  file: ".factory/workflows/acme.reporting.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.reporting", version: 1 },
    spec: {
      artifacts: { findings: { type: "meta/findings" } },
      stages: [{ id: "mine", kind: "gate", gates: ["a", "b", "c"], outputs: ["findings"] }],
      gates: {
        a: { kind: "builtin.ledger_mine", enforcement: "hard_mandatory" },
        b: { kind: "builtin.ledger_mine", enforcement: "hard_mandatory" },
        c: { kind: "builtin.ledger_mine", enforcement: "hard_mandatory" },
      },
    },
  },
};

describe("gateEvidence over an old log with labels that spell object members", () => {
  it("folds them without throwing, keeps the identifier ones, and replays with no drift", async () => {
    const store = memoryStore();
    const blobs = memoryBlobStore();
    // An older engine recorded these labels inside the pass, before its completion. Two gates
    // report `findings`, so the stage blocks and the run (and its evidence) stays readable.
    const reports: Record<string, unknown> = { findings: { n: 1 } };
    for (const label of ["constructor", "__proto__", "toString", "Free-form report"])
      Object.defineProperty(reports, label, { value: { label }, enumerable: true });
    const old = await setup({
      store: beforeTheGateEvidence(store),
      blobs,
      docs: [reporting],
      specsFrom: "acme.reporting",
      gateOutputs: () => reports,
      gatesByStage: { mine: [{ outcome: "satisfied", reportedBy: ["a", "b"] }] },
    });
    const runId = await old.submit({ workflow: "acme.reporting" });
    await old.drain();
    const labels = (await old.events(runId))
      .filter((e) => e.type === "gate.result_recorded")
      .flatMap((e) => (e.payload as { evidence: { label?: string }[] }).evidence)
      .map((r) => r.label);
    expect(labels).toContain("__proto__");
    expect(labels).toContain("constructor");

    const now = await setup({ store, blobs, docs: [reporting], specsFrom: "acme.reporting" });
    const views = (await now.engine.core.projections(`run:${runId}`)) as Record<string, unknown>;
    const [byGate] = Object.values(gateEvidenceOf(views[GATE_EVIDENCE], runId) ?? {});
    const json = async (value: unknown) => [
      {
        hash: await blobs.put(canonical(value), "application/json"),
        mediaType: "application/json",
      },
    ];
    expect(byGate?.a).toEqual({
      findings: await json({ n: 1 }),
      constructor: await json({ label: "constructor" }),
    });
    expect(Object.getPrototypeOf(byGate?.a)).toBe(Object.prototype);
    expect((await now.view(runId)).current).toMatchObject({ kind: "blocked" });
    expect((await now.checkLog()).matches).toBe(true);
  });
});

describe("a gate stage's declared output (property)", () => {
  it("is published exactly once when one passing gate reports it, else the stage blocks", async () => {
    await fc.assert(
      fc.asyncProperty(fc.subarray(["a", "b", "c"]), async (reporters) => {
        const t = await setup({
          docs: [reporting],
          specsFrom: "acme.reporting",
          gateOutputs: () => ({ findings: { n: reporters.length } }),
          gatesByStage: { mine: [{ outcome: "satisfied", reportedBy: reporters }] },
        });
        const runId = await t.submit({ workflow: "acme.reporting" });
        await t.drain();
        const v = await t.view(runId);
        const recorded = (await t.events(runId)).filter((e) => e.type === "artifact.recorded");
        if (reporters.length === 1) {
          expect(recorded).toHaveLength(1);
          expect(v.status).toBe("succeeded");
        } else {
          expect(recorded).toHaveLength(0);
          expect(v.current).toMatchObject({ kind: "blocked", reason: "gate_error" });
        }
      }),
      { numRuns: 8 },
    );
  });
});
