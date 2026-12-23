/**
 * The labelled report evidence each gate recorded (issue #384), which a `gate` stage that declares
 * `outputs` publishes as those outputs once its pass clears. Kept as a global projection
 * (`gateEvidence`), like `resolutions.ts`, not as a field on `RunView`'s row: `run` is `perStream`,
 * and a store written before such a field existed would have a stored row missing it, which
 * `factory replay`'s full refold would disagree with. A global projection folds the same way on
 * every read, stored row or replay.
 *
 * Evidence is kept for every result, not only passes: a person may resolve an inconclusive gate to
 * a pass, and its report is then what the stage publishes. The decider keeps only the gates whose
 * recorded result on the pass is `pass`. A run's entry is dropped once the run ends, so the book
 * holds only running runs.
 */
import type { EventEnvelope, GateResultRecordedPayload } from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import { TERMINAL } from "./state.ts";

/** The projection's name, beside the run domain's `run`, `budget` and `resolutions`. */
export const GATE_EVIDENCE = "gateEvidence";
/** The version of the book's fold. Raise it when `reduceGateEvidence` changes what it keeps. */
export const GATE_EVIDENCE_VERSION = 1;

/** One labelled report. */
export type LabelledEvidence = { hash: string; mediaType?: string };

/** Labelled report evidence by run id, then pass id, then gate, then label. */
export type GateEvidenceState = Record<string, GateEvidenceOfRun>;

/** One run's labelled evidence, by pass id, then gate, then label. */
export type GateEvidenceOfRun = Record<string, Record<string, Record<string, LabelledEvidence[]>>>;

export const EMPTY_GATE_EVIDENCE: GateEvidenceState = {};

function labelled(p: GateResultRecordedPayload): Record<string, LabelledEvidence[]> {
  const byLabel: Record<string, LabelledEvidence[]> = {};
  for (const ref of p.evidence ?? []) {
    if (ref.kind !== "report" || typeof ref.label !== "string" || ref.label === "") continue;
    const entry = {
      hash: ref.hash,
      ...(ref.mediaType === undefined ? {} : { mediaType: ref.mediaType }),
    };
    byLabel[ref.label] = [...(byLabel[ref.label] ?? []), entry];
  }
  return byLabel;
}

/** Folds one event into the book. Returns `state` itself when nothing changed. */
export function reduceGateEvidence(state: GateEvidenceState, e: EventEnvelope): GateEvidenceState {
  if (e.type === "run.status_changed") {
    const p = e.payload as { runId?: string; to?: string };
    if (p.runId === undefined || !TERMINAL.has(p.to as never) || !Object.hasOwn(state, p.runId))
      return state;
    const { [p.runId]: _ended, ...rest } = state;
    return rest;
  }
  if (e.type !== "gate.result_recorded") return state;
  const p = e.payload as GateResultRecordedPayload;
  const byLabel = labelled(p);
  const byPass = state[p.runId] ?? {};
  const byGate = byPass[p.passId] ?? {};
  // A gate's later result in the same pass (its retry after an error) replaces what it reported.
  if (Object.keys(byLabel).length === 0) {
    if (!Object.hasOwn(byGate, p.gate)) return state;
    const { [p.gate]: _replaced, ...rest } = byGate;
    return { ...state, [p.runId]: { ...byPass, [p.passId]: rest } };
  }
  return {
    ...state,
    [p.runId]: { ...byPass, [p.passId]: { ...byGate, [p.gate]: byLabel } },
  };
}

/** The run domain's `gateEvidence` projection. */
export const gateEvidenceProjection = {
  appliesTo: (e: EventEnvelope) =>
    e.type === "gate.result_recorded" ||
    (e.type === "run.status_changed" && TERMINAL.has((e.payload as { to?: string }).to as never)),
  version: GATE_EVIDENCE_VERSION,
  initial: EMPTY_GATE_EVIDENCE as unknown as Json,
  reduce: (state: Json, e: EventEnvelope) =>
    reduceGateEvidence(state as unknown as GateEvidenceState, e) as unknown as Json,
};

/** `runId`'s labelled evidence, by pass then gate then label, over the projection's row. */
export function gateEvidenceOf(state: unknown, runId: string): GateEvidenceOfRun | undefined {
  return (state as GateEvidenceState | undefined)?.[runId];
}
