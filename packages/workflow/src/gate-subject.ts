/**
 * The subject of a gate pass over no input (issue #384): a `gate` stage that names no `input`,
 * finds no change in the run, and declares `outputs` its gates produce (`meta.improve`'s `mine`).
 * Gate events need a real hash to bind results, waivers and resolutions to, so the pass checks a
 * stand-in whose hash is derived from the run and the full stage instance: each attempt and
 * iteration of the stage is a fresh subject, and nothing carries over from an earlier one.
 */
import type { StageInstance } from "@agentrail/contracts";
import { canonical, hashBytes } from "./canonical.ts";
import type { ProducedArtifact } from "./contract.ts";

/** The stand-in's artifact type: never a run artifact, never stored as a blob. */
export const NO_INPUT_TYPE = "factory/no-input";

/**
 * Artifact types a gate stage can't output: a change, which only an agent writes, and a harness's
 * transcript or resume bundle, which are an agent attempt's own bookkeeping, not run artifacts.
 * Compile refuses them; the decider refuses them again for a config compiled before.
 */
export const NOT_GATE_OUTPUTS: ReadonlySet<string> = new Set([
  "git/change",
  "harness/transcript",
  "harness/resume",
]);

export function inputlessSubject(runId: string, stage: StageInstance): ProducedArtifact {
  const instance = {
    id: stage.id,
    attempt: stage.attempt,
    ...(stage.iteration === undefined ? {} : { iteration: stage.iteration }),
    ...(stage.branch === undefined ? {} : { branch: stage.branch }),
  };
  return {
    name: "no_input",
    type: NO_INPUT_TYPE,
    hash: hashBytes(canonical({ kind: NO_INPUT_TYPE, runId, stage: instance })),
  };
}
