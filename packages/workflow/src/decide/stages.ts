import type { GateStage, Stage } from "@agentrail/contracts";
import { evalCondition, UNKNOWN_CHANGE } from "../cel.ts";
import { remainingLoopBudget } from "../loop-reservation.ts";
import { producedBy } from "../spawn.ts";
import { type ArtifactRecord, currentChange } from "../state.ts";
import { startAgent } from "./agent-attempt.ts";
import { changeStatsOf, type DecisionContext, emit, scope, stages } from "./context.ts";
import { startEffect } from "./effects.ts";
import { startFanout } from "./fanout.ts";
import { startLive } from "./live-effects.ts";
import { iterationFinished, startIteration, stopLoopForBudget } from "./loop.ts";
import { startSpawn } from "./spawn.ts";
import { block, status } from "./status.ts";
import { startWait } from "./wait.ts";

/** Stages before `before` (exclusive) that were skipped and whose `when` holds now. */
function owed(
  m: DecisionContext,
  after: number,
  before: number,
  alsoRerun: readonly string[] = [],
): Stage | undefined {
  const list = stages(m);
  for (let i = after + 1; i < before; i++) {
    const st = list[i] as Stage;
    if (alsoRerun.includes(st.id)) return st;
    if (!m.s.skipped.includes(st.id)) continue;
    if (st.when === undefined) return st;
    const holds = evalCondition(st.when, scope(m));
    if (holds.ok && holds.value) return st;
  }
  return undefined;
}

/** Continues after `from` completed: owed stages first, then the next in order, skipping `when`s. */
export function advance(m: DecisionContext, from: string) {
  const list = stages(m);
  const index = (id: string | undefined) =>
    id === undefined ? -1 : list.findIndex((s) => s.id === id);
  let at = from;
  for (let guard = 0; guard <= list.length * 3; guard++) {
    const fromIdx = index(at);
    const inDetour = m.s.detour.includes(at);
    let next: Stage | undefined;
    if (inDetour) {
      next = owed(
        m,
        fromIdx,
        index(m.s.cursor),
        m.s.detour.filter((id) => index(id) > fromIdx),
      );
      next ??= list[index(m.s.cursor) + 1];
    } else {
      next = owed(m, -1, fromIdx) ?? list[fromIdx + 1];
    }
    if (next === undefined) {
      if (m.s.loop) iterationFinished(m);
      else finish(m);
      return;
    }
    const entered = enter(m, next);
    if (entered !== "skipped") return;
    at = next.id;
  }
  block(m, "policy_denied", "The workflow's stage graph did not settle.");
}

function finish(m: DecisionContext) {
  status(m, "succeeded", { reason: "completed", detail: "Every stage of the workflow completed." });
}

/** Starts a stage, or records it skipped when its `when` is false. */
export function enter(
  m: DecisionContext,
  stage: Stage,
  attempt = (m.s.attempts[stage.id] ?? 0) + 1,
): "started" | "skipped" | "blocked" {
  const instance = { id: stage.id, attempt, ...(m.s.loop && { iteration: m.s.loop.iteration }) };
  if (stage.when !== undefined && !m.s.skipped.includes(stage.id)) {
    const holds = evalCondition(stage.when, scope(m));
    if (!holds.ok) {
      // A change whose statistics couldn't be read is no empty change (P2-R3a H8): a guard that
      // reads it waits for a person's retry, which reads them again.
      const unread = changeStatsOf(m.s, m.deps, m.reread) === UNKNOWN_CHANGE;
      const detail = unread
        ? `Stage ${stage.id}'s when reads the run's change, whose paths and size couldn't be read (${holds.error}). Retry once they can be.`
        : `Stage ${stage.id}'s when could not be evaluated: ${holds.error}`;
      block(m, "policy_denied", detail.slice(0, 500), { stage: instance });
      return "blocked";
    }
    if (!holds.value) {
      emit(m, "stage.skipped", {
        runId: m.s.runId,
        stage: { ...instance, attempt: Math.max(1, m.s.attempts[stage.id] ?? 1) },
        reason: "when_false",
        kind: stage.kind,
      });
      return "skipped";
    }
  }
  if (m.s.loop) {
    const allowance = remainingLoopBudget(m.s, m.config, m.now);
    if (allowance && (allowance.exhaustedTotal || allowance.exhaustedIteration)) {
      stopLoopForBudget(m);
      return "started";
    }
  }
  switch (stage.kind) {
    case "wait":
      startWait(m, stage, instance);
      return "started";
    case "loop":
      emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "loop" });
      startIteration(m, stage, instance, 1);
      return "started";
    case "agent":
      return startAgent(m, stage, attempt);
    case "approval":
      status(m, "running", { reason: "stage_started", stage: instance });
      emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "approval" });
      return "started";
    case "effect":
      return startEffect(m, stage, attempt);
    case "gate": {
      status(m, "running", { reason: "stage_started", stage: instance });
      emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "gate" });
      const input = gateStageInput(m, stage);
      const inputless = input === undefined && !currentChange(m.s);
      // A gate stage that names no input and finds no change runs over nothing only when it
      // publishes outputs its gates produce (issue #384), and never with a judge: it would have
      // nothing to judge.
      const judge = inputless ? judgeGateOf(m, stage) : undefined;
      const runsInputless =
        inputless && stage.input === undefined && (stage.outputs?.length ?? 0) > 0 && !judge;
      if (typeof input === "string" || (inputless && !runsInputless)) {
        block(
          m,
          "policy_denied",
          typeof input === "string"
            ? `Gate stage ${stage.id} checks ${input}, which no stage has produced.`
            : judge !== undefined && stage.input === undefined && (stage.outputs?.length ?? 0) > 0
              ? `Gate stage ${stage.id} has no input for its llm_judge gate ${judge} to judge.`
              : `Gate stage ${stage.id} has no change to check.`,
          { stage: instance },
        );
        return "blocked";
      }
      // The input it names is what its passes check (P2-R1 H1), not the run's newest change.
      if (input !== undefined)
        emit(m, "stage.submitted", {
          runId: m.s.runId,
          stage: instance,
          artifacts: [{ name: input.name, hash: input.hash }],
        });
      status(m, "verifying", { reason: "submitted", stage: instance });
      return "started";
    }
    case "verify_live":
      return startLive(m, stage, attempt);
    case "fanout":
      return startFanout(m, stage, attempt);
    case "spawn":
      return startSpawn(m, stage, attempt);
    default:
      block(m, "policy_denied", "Unsupported stage kind.", {
        stage: instance,
      });
      return "blocked";
  }
}

/** The first of a gate stage's gates that is an `llm_judge`, by name. */
function judgeGateOf(m: DecisionContext, stage: GateStage): string | undefined {
  return stage.gates.find((g) => m.config.gates[g]?.kind === "llm_judge");
}

/**
 * The change a `gate` stage checks (P2-R1 H1): the current version of the `git/change` its `input`
 * names (`<output>`, or `<stage>.<output>`: what that stage last produced, `producedBy`, even when
 * it repeated a change another stage recorded first, P2-R1b 5). Undefined when it names none, or
 * names an artifact that isn't a `git/change`: it checks the run's newest change, as before. The
 * input's name when it names a change no stage has produced.
 */
function gateStageInput(m: DecisionContext, stage: GateStage): ArtifactRecord | string | undefined {
  if (stage.input === undefined) return undefined;
  if (stage.input.endsWith(".best")) {
    const binding = m.s.loopResults?.[stage.input.slice(0, -5)]?.best;
    return m.s.versions.find((v) => v.hash === binding?.hash) ?? stage.input;
  }
  const dot = stage.input.lastIndexOf(".");
  const name = dot === -1 ? stage.input : stage.input.slice(dot + 1);
  const producer = dot === -1 ? undefined : stage.input.slice(0, dot);
  if (m.config.definition.spec.artifacts?.[name]?.type !== "git/change") return undefined;
  const found = producer === undefined ? m.s.artifacts[name] : producedBy(m.s, producer, name);
  return found?.git === undefined ? stage.input : found;
}
