/**
 * Every gate kind a verification can run, and the verifier sandbox for the execution tier.
 *
 * | Tier | Kinds | From |
 * |---|---|---|
 * | static | protected_paths, diff_limits, dedupe, changed_files_match_intent, policy | @agentrail/gates |
 * | execution | command, fail_to_pass, secret_scan | @agentrail/verifier |
 * | external | required_checks, external_check | @agentrail/github |
 * | judge | llm_judge | @agentrail/judge, only with a model catalog and model-proxy access |
 *
 * Without a judge model, an `llm_judge` gate still has an evaluator: it returns `error` with the
 * reason, so an advisory judge is recorded as an error and doesn't block, while a soft_mandatory
 * one fails closed. It sits in the judge tier, so it runs last like a real judge.
 *
 * A judge's `pass_when` is CEL over the judge's output (`verdict`, `confidence`, `findings`, the
 * same declarations `factory validate` checks it with). `buildEvaluators` wires that evaluator
 * itself, so `factory gate run` and `factory up --verify` both get it (R1 finding JDG-01), and
 * compiles the expression before the model is called: a broken `pass_when` costs no tokens.
 */
import { type CheckedProgram, compile, evaluate, gateResultVariables } from "@agentrail/cel";
import type { RunnerSpec } from "@agentrail/contracts";
import {
  createStaticBuiltins,
  type DedupeLookup,
  type EvidenceSink,
  type GateEvaluator,
  type VerifierProvider,
} from "@agentrail/gates";
import { type GitHubClient, githubGateEvaluator } from "@agentrail/github";
import {
  type CalibrationSink,
  type CatalogEntry,
  createJudgeEvaluator,
  type JudgeModel,
  type JudgeOutput,
  type PassWhenEvaluator,
} from "@agentrail/judge";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import {
  citationsResolveEvaluator,
  createCommandEvaluator,
  createFailToPassEvaluator,
  createPerfEvaluator,
  createVerifierProvider,
  DEFAULT_VERIFIER_IMAGE,
  type HandoffScanner,
  handoffSecretScanEvaluator,
  type IncidentEvidence,
  runbookDryRunEvaluator,
  secretScanEvaluator,
} from "@agentrail/verifier";
import type { GitAuth } from "./git-tree.ts";

export type JudgeAccess = {
  /** Reaches models through @agentrail/model-proxy (`createProxyJudgeModel`) or a fake. */
  model: JudgeModel;
  catalog: readonly CatalogEntry[];
  calibration?: CalibrationSink;
  /** Default: `celPassWhen`. */
  passWhen?: PassWhenEvaluator;
};

export type VerifierSettings = {
  /** "docker" (default) or "local", which runs gate commands on this machine without isolation. */
  isolation?: "docker" | "local";
  /** Authorization for the host-side Git fetch of base and head. Never enters the sandbox. */
  gitAuth?: GitAuth;
  /** Docker container names start with this (default "agentrail-verifier"). */
  containerPrefix?: string;
  /** A verified gitleaks executable, needed by secret_scan with local isolation. */
  gitleaksPath?: string;
  /** Replaces the verifier sandbox entirely (tests, other adapters). */
  provider?: VerifierProvider;
};

export const UNCONFIGURED_JUDGE: GateEvaluator = {
  kinds: ["llm_judge"],
  tier: "judge",
  async evaluate() {
    return {
      result: "error",
      summary: "No judge model is configured (a model catalog and model-proxy access)",
    };
  },
};

const programs = new Map<string, CheckedProgram>();
const JUDGE_VARIABLES = gateResultVariables.llm_judge ?? {};

function compilePassWhen(
  expression: string,
): { ok: true; program: CheckedProgram } | { ok: false; error: string } {
  const cached = programs.get(expression);
  if (cached) return { ok: true, program: cached };
  const compiled = compile(expression, { variables: JUDGE_VARIABLES, expect: "bool" });
  if (!compiled.ok)
    return {
      ok: false,
      error: compiled.errors.map((e) => `${e.line}:${e.column}: ${e.message}`).join("; "),
    };
  if (programs.size >= 256) programs.clear();
  programs.set(expression, compiled.program);
  return { ok: true, program: compiled.program };
}

/** The judge's output as CEL sees it: a finding without a path has path "". */
function judgeBindings(output: JudgeOutput) {
  return {
    verdict: output.verdict,
    confidence: output.confidence,
    findings: output.findings.map((f) => ({
      severity: f.severity,
      message: f.message,
      path: f.path ?? "",
    })),
  };
}

/** Evaluates a judge gate's `pass_when` with @agentrail/cel. */
export const celPassWhen: PassWhenEvaluator = async (expression, output) => {
  const compiled = compilePassWhen(expression);
  if (!compiled.ok) return { ok: false, error: `does not compile: ${compiled.error}` };
  const result = evaluate(compiled.program, judgeBindings(output));
  if (!result.ok) return { ok: false, error: result.error.message };
  if (typeof result.value !== "boolean") return { ok: false, error: "did not return a bool" };
  return { ok: true, value: result.value };
};

/** The judge, refusing a `pass_when` that doesn't compile before it calls a model. */
function checkPassWhenFirst(judge: GateEvaluator): GateEvaluator {
  return {
    ...judge,
    async evaluate(ctx) {
      const expression = (ctx.gate.spec as { pass_when?: unknown }).pass_when;
      if (typeof expression === "string") {
        const compiled = compilePassWhen(expression);
        if (!compiled.ok)
          return {
            result: "error",
            summary: "The judge's pass_when does not compile",
            detail: `${compiled.error}\n\npass_when: ${expression}`,
          };
      }
      return judge.evaluate(ctx);
    },
  };
}

/** Never another run for the same work item: one PR is one work item and one verify run. */
export const ONE_RUN_PER_PULL_REQUEST: DedupeLookup = async () => [];

export interface DomainEvaluatorsInput {
  perf?: {
    plan: Parameters<typeof createPerfEvaluator>[0];
    provider: Parameters<typeof createPerfEvaluator>[1];
  };
  sre?: {
    citations?: IncidentEvidence;
    runbookDryRun?: Parameters<typeof runbookDryRunEvaluator>[0];
    handoffScan?: { schemaDigest: string; scanner: HandoffScanner };
  };
  /** Additional pack-supplied evaluators (for example DevOps gates or future Wave 3 packs). */
  extra?: readonly GateEvaluator[];
}

export function buildEvaluators(input: {
  github: GitHubClient;
  githubPollMs?: number;
  dedupe?: DedupeLookup;
  judge?: JudgeAccess;
  domains?: DomainEvaluatorsInput;
}): GateEvaluator[] {
  const domainEvaluators: GateEvaluator[] = [];
  if (input.domains?.perf)
    domainEvaluators.push(
      createPerfEvaluator(input.domains.perf.plan, input.domains.perf.provider),
    );
  if (input.domains?.sre?.citations)
    domainEvaluators.push(citationsResolveEvaluator(input.domains.sre.citations));
  if (input.domains?.sre?.runbookDryRun)
    domainEvaluators.push(runbookDryRunEvaluator(input.domains.sre.runbookDryRun));
  if (input.domains?.sre?.handoffScan)
    domainEvaluators.push(
      handoffSecretScanEvaluator(
        input.domains.sre.handoffScan.schemaDigest,
        input.domains.sre.handoffScan.scanner,
      ),
    );
  if (input.domains?.extra) domainEvaluators.push(...input.domains.extra);
  return [
    ...createStaticBuiltins({ dedupe: input.dedupe ?? ONE_RUN_PER_PULL_REQUEST }),
    createCommandEvaluator(),
    createFailToPassEvaluator(),
    secretScanEvaluator,
    githubGateEvaluator(input.github, input.githubPollMs),
    input.judge ? judgeEvaluator(input.judge) : UNCONFIGURED_JUDGE,
    ...domainEvaluators,
  ];
}

/** The `llm_judge` evaluator, with `pass_when` checked before the model is called. */
export function judgeEvaluator(judge: JudgeAccess): GateEvaluator {
  const evaluator = createJudgeEvaluator({
    model: judge.model,
    catalog: judge.catalog,
    ...(judge.calibration ? { calibration: judge.calibration } : {}),
    passWhen: judge.passWhen ?? celPassWhen,
  });
  return judge.passWhen ? evaluator : checkPassWhenFirst(evaluator);
}

/**
 * The verifier provider for one verification. `runner` is the plan's runner, used when a gate
 * names none; `runners` are the base revision's `.factory/runners`.
 */
export function buildVerifier(input: {
  settings: VerifierSettings;
  evidence: EvidenceSink;
  runner: string | undefined;
  runners: Readonly<Record<string, RunnerSpec>>;
}): VerifierProvider {
  const { settings } = input;
  if (settings.provider) return settings.provider;
  const isolation = settings.isolation ?? "docker";
  return createVerifierProvider({
    evidence: input.evidence,
    isolation,
    resolveRunner(name) {
      const chosen = name ?? input.runner;
      if (chosen === undefined) return {};
      const spec = input.runners[chosen];
      if (!spec) throw new Error(`runner ${chosen} is not in .factory/runners`);
      return spec;
    },
    ...(settings.gitAuth ? { gitAuth: settings.gitAuth } : {}),
    ...(settings.gitleaksPath ? { gitleaksPath: settings.gitleaksPath } : {}),
    // One name for every container the verifier starts (sandboxes and the gitleaks helper).
    namePrefix: settings.containerPrefix ?? "agentrail-verifier",
    ...(isolation === "docker"
      ? {
          sandboxProvider: createDockerProvider({
            untrusted: true,
            image: DEFAULT_VERIFIER_IMAGE,
            containerNamePrefix: settings.containerPrefix ?? "agentrail-verifier",
          }),
        }
      : {}),
  });
}
