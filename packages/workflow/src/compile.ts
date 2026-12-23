/**
 * Compile: from a `.factory/` directory's documents to the workflows a run can execute.
 *
 * A compiled workflow is self-contained: its effective definition (`extends:` applied), and every
 * gate, approval policy, agent, task profile, runner and pool its stages use, plus the factory's
 * routing and defaults. It is pinned by a `TemplatePin` (name, version and the digest of the
 * canonical effective definition) and identified as a whole by `configDigest`, the digest of the
 * canonical JSON of everything a run reads (`RunConfig`). `run.created` records both, and the
 * coordinator stores the `RunConfig` in the blob store under its digest, so a run keeps the
 * configuration it started with across restarts and config changes.
 *
 * Errors are values that name the file and the JSON Pointer of the offending value.
 *
 * Phase 2 (P2-37): `fanout` stages compile (fanout.ts). The top level has at most one, since its
 * fanout's branches push to `factory/<run>/b<n>`, and no other stage may be named like a branch.
 * Its branches are checked as an agent stage is; its gates, its selection's metrics and judge,
 * its partitions' globs and its merge's gates must all resolve. Gates and partitions need the
 * branch to output exactly one `git/change`: a pass runs on a change, and a merge merges them.
 * Each bounded loop body may have one additional fanout, scoped to its iteration.
 *
 * Wave 4 (P2-40b): `spawn` stages compile (spawn.ts). The workflow a stage spawns must be one of
 * this factory's, its `from` an earlier agent stage's `factory/tasks` output, and its `params`
 * ones the child workflow declares; the child's declared params are pinned in `RunConfig.spawns`,
 * so a task list's params are checked before any child is created. Workflows that spawn each other
 * in a cycle don't compile, whichever of them is asked for. Typed inputs pin the child declaration and producer output reference.
 *
 * Wave 4 (P2-40a, ADR-0019): compiled on the coordinator under a team policy
 * (`CompileOptions.teamPolicy`), each workflow is brought up to the policy's floors (floors.ts):
 * what has an order is raised and recorded in `RunConfig.floors`, and what doesn't is refused
 * with the place it is at. The pin (`RunConfig.teamPolicy`) and the rules a run reads while it
 * runs (`RunConfig.policy`) are part of the config, so `configDigest` covers them. A workflow's
 * `spec.profiles` names the profiles its stages may be given; a stage or agent naming another
 * doesn't compile.
 */
import { type CelShape, fromValue } from "@agentrail/cel";
import {
  type AgentStage,
  type ApprovalPolicySpec,
  type ArtifactDecl,
  type Budgets,
  boundedLoop,
  type Defaults,
  type Factory,
  type FanoutStage,
  type GateSpec,
  type ModelRouter,
  type ModelRouterSpec,
  type Pool,
  type PoolSpec,
  type RoutingEntry,
  type Runner,
  type RunnerSpec,
  type Stage,
  type TaskProfile,
  type TaskProfileSpec,
  type TeamPolicyPin,
  type TeamPolicySpec,
  type TemplatePin,
  unguardedCalendarEffects,
  validate,
  type WorkflowDefinition,
  type WorkItem,
} from "@agentrail/contracts";
import { parseDuration, parseGlobs } from "@agentrail/gates";
import { canonical, digestOf, hashBytes } from "./canonical.ts";
import { checkCel, isTemplate, scopeOf } from "./cel.ts";
import type { AgentDefinition, Result, TeamPolicyView } from "./contract.ts";
import { BRANCH, branchGates } from "./fanout.ts";
import { applyFloors, type FloorRaise } from "./floors.ts";
import { NOT_GATE_OUTPUTS } from "./gate-subject.ts";
import { loopBody, loopLimits, loopScope, splitOutputRef } from "./loop.ts";
import { type Retention, validRetention, withinRetentionCeiling } from "./retention.ts";
import { checkRouterExpressions, checkRouterPolicy } from "./router.ts";

// The floors are part of compiling (P2-40a): exported with it, as engine.ts exports preflight.
export * from "./floors.ts";

import { type ExtendsEntry, isRec, type Rec, resolveExtendsIn } from "./overlay.ts";
import { globsMayOverlap } from "./partition-overlap.ts";
import { type ParamTypes, paramProblem, paramTypes, TASKS_TYPE, taskSource } from "./spawn.ts";
import { compileSpawnInputs, type SpawnInput, scopedSpawnStage } from "./spawn-inputs.ts";
import { builtinTemplates } from "./templates.ts";
import { integersAsBigint } from "./typed-yaml.ts";
import { waitScope } from "./wait.ts";

/** One parsed YAML document of a `.factory/` directory. */
export type FactoryDocument = {
  file: string;
  data: unknown;
  /**
   * The same document with integers written as integers as `bigint` (`typedYaml`), when the
   * reader has it. A workflow's `params` take their CEL types from it (`3` an `int`, `3.0` a
   * `double`), as `factory validate` types them. Without it, every number is a `double`.
   */
  typed?: unknown;
};

export type CompileError = {
  file: string;
  /** JSON Pointer into the document (`/spec/stages/2/when`). */
  path: string;
  code: string;
  message: string;
};

export type LoadAgent = (
  name: string,
) => Promise<Result<AgentDefinition>> | Result<AgentDefinition>;

/** Everything a run reads from its configuration. Its canonical JSON digest is `configDigest`. */
export type RunConfig = {
  pin: TemplatePin;
  source: { file: string; extends?: string };
  definition: WorkflowDefinition;
  gates: Record<string, GateSpec>;
  approvals: Record<string, ApprovalPolicySpec>;
  agents: Record<string, AgentDefinition>;
  profiles: Record<string, TaskProfileSpec>;
  runners: Record<string, RunnerSpec>;
  pools: Record<string, PoolSpec>;
  /** Pinned declarative model routers referenced by this workflow (ADR-0028). Absent when unused. */
  routers?: Record<string, ModelRouterSpec>;
  routing: RoutingEntry[];
  factoryDefaults: Defaults;
  /**
   * Wave 4 (ADR-0019): the repository's factory.yaml `budgets`, which admission checks when a
   * run starts (its `workflow` and `factory` windows). Absent when factory.yaml sets none.
   */
  budgets?: Budgets;
  retention?: Retention;
  /**
   * Wave 4 (ADR-0019 §3): the team policy this config was compiled under. Absent in solo mode
   * and before a team sets one (version 0). The transaction that starts a run refuses it
   * (`stale_policy`) when the coordinator's policy is no longer this one.
   */
  teamPolicy?: TeamPolicyPin;
  /**
   * The pinned policy's rules a run reads while it runs: what it allows (a templated harness,
   * model or profile, checked when its stage starts), what is never auto-approved, the effectors
   * that need an approval, and the team budget admission checks. Present with `teamPolicy`.
   */
  policy?: TeamPolicySpec;
  /** Registry classifications pinned for calendar-protected dispatch. */
  effectClasses?: Record<string, string>;
  /** What each floor raised in this workflow, for `factory explain`. Absent when none did. */
  floors?: FloorRaise[];
  /**
   * P2-F76 (P2-R1 H4): when the pinned policy restricts models or providers, the default model of
   * each harness a stage may run with, as compile's harness registry gave it
   * (`CompileOptions.harnessModel`). The stage start checks the model a stage that names none
   * runs against the policy with it. Absent otherwise.
   */
  harnessModels?: Record<string, string>;
  /**
   * Wave 4 (P2-40b): for each spawn stage, the workflow its children run as this factory resolved
   * it (`name@version`), and the JSON type of each param that workflow declares, so a task list's
   * params are checked whole before any child is created. Absent without a spawn stage. With the
   * child's `paramShape` when it has one (see below), so a fraction for an integer param is
   * refused while planning, as the coordinator would refuse that child.
   */
  spawns?: Record<
    string,
    { workflow: string; params: ParamTypes; paramShape?: CelShape; inputs?: SpawnInput[] }
  >;
  /**
   * The CEL type of `params` as the workflow's YAML writes the defaults (`3` an `int`, `3.0` a
   * `double`), which JSON can't tell apart. A run types its params with it, as `factory validate`
   * did. Absent when the values alone give the same types (no integer defaults), and in
   * configurations compiled before it existed: their params are typed from their values.
   */
  paramShape?: CelShape;
};

export type CompiledWorkflow = RunConfig & { configDigest: string };

export type IntakeMapping = { type: string; workflow: string; id?: string; filter?: Rec };

export type CompiledFactory = {
  /** Every complete workflow, by `name@version`. */
  workflows: CompiledWorkflow[];
  /** factory.yaml's intake sources, and each workflow's own, mapped to the workflow they start. */
  intake: IntakeMapping[];
  /** The highest version of `name`, or that exact version. */
  get(name: string, version?: number): CompiledWorkflow | undefined;
  /**
   * The built-in workflows the team policy refuses, left out of `workflows` (P2-F82): a submit
   * or an intake source that names one is refused with why. Absent or empty: none.
   */
  leftOut?: LeftOutBuiltin[];
};

/**
 * A built-in workflow left out under a team policy that refuses it (P2-F82, ADR-0019). The
 * repository can't change a built-in, so a refusal in the built-in's own file doesn't fail the
 * compile: the built-in is left out with a warning, and what names it is refused. A refusal at
 * one of the repository's files (factory.yaml's defaults) is still an error. A repository
 * workflow that `extends` the built-in is compiled, or refused, on its own merits.
 */
export type LeftOutBuiltin = {
  /** `name@version`. */
  workflow: string;
  /** `builtin:<name>@<version>`. */
  file: string;
  /** What the policy refuses in its own file: compile's `team_policy_*` errors there. */
  refusals: CompileError[];
  /** One sentence naming the built-in and the policy's rules, for a warning or a refusal. */
  message: string;
};

export type CompileOptions = {
  loadAgent: LoadAgent;
  /** Transform a resolved workflow before schema and policy checks (e.g. a benchmark variant). */
  configureWorkflow?: (definition: WorkflowDefinition) => WorkflowDefinition;
  /** Effector names the factory has. When given, an effect stage naming another is an error. */
  effectors?: readonly string[];
  effectClass?: (effector: string) => string | undefined;
  /** Include the built-in templates (dev.issue-to-pr) as bases and as workflows. Default true. */
  builtins?: boolean;
  /**
   * Wave 4 (ADR-0019): the coordinator's team policy. Version 0 (or absent, or no `policy`):
   * nothing is raised or refused and no pin is written, exactly as before.
   */
  teamPolicy?: TeamPolicyView;
  /**
   * Called with each raise as compile makes it, whether or not the factory compiles in the end,
   * so `factory validate --team-policy` reports every raise beside the refusals.
   */
  onFloor?: (raise: FloorRaise) => void;
  /** Observes each resolved workflow, including refusals located in shared configuration files. */
  onWorkflow?: (result: {
    workflow: string;
    raises: readonly FloorRaise[];
    errors: readonly CompileError[];
  }) => void;
  /** How messages name the policy (`factory validate` names the file). Default `team policy v<n>`. */
  policyLabel?: string;
  /**
   * Called with each built-in workflow the team policy refuses, as compile leaves it out
   * (`CompiledFactory.leftOut`), whether or not the factory compiles in the end: `factory up`
   * logs it and `factory validate --team-policy` reports it as a warning.
   */
  onLeftOut?: (left: LeftOutBuiltin) => void;
  /**
   * P2-F76 (P2-R1 H4): the harness registry, the model a harness runs when no layer names one
   * (`defaultHarnessModel` in @agentrail/agent-stage). Under a policy that restricts models, a
   * stage that names none is checked against its harness's default; without the registry it is
   * refused, since what it would run can't be checked.
   */
  harnessModel?: (harness: string) => string | undefined;
};

const pointer = (path: ReadonlyArray<string | number>) =>
  path.length === 0
    ? ""
    : `/${path.map((s) => String(s).replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;

type WorkflowEntry = ExtendsEntry & { builtin: boolean };

function kindOf(data: unknown): string | undefined {
  return isRec(data) && typeof data.kind === "string" ? data.kind : undefined;
}
function nameOf(data: unknown): string | undefined {
  return isRec(data) && isRec(data.metadata) && typeof data.metadata.name === "string"
    ? data.metadata.name
    : undefined;
}

/** The gate kinds a `verify_live` stage can watch: checks the forge reports on a commit. */
export const LIVE_GATE_KINDS: readonly string[] = ["builtin.required_checks", "external_check"];

/** A sample work item, for type-checking expressions at compile time. */
const SAMPLE_WORK: WorkItem = {
  id: "w_compile",
  title: "compile",
  source: { type: "web" },
  requester: { kind: "user", id: "compile" },
  domain: "software",
  createdAt: "2026-01-01T00:00:00.000Z",
};

export async function compileFactory(
  documents: readonly FactoryDocument[],
  options: CompileOptions,
): Promise<Result<CompiledFactory, CompileError[]>> {
  const errors: CompileError[] = [];
  const err = (file: string, path: ReadonlyArray<string | number>, code: string, message: string) =>
    errors.push({ file, path: pointer(path), code, message });

  // 1. Documents by kind, each checked against its schema.
  const workflows: WorkflowEntry[] = [];
  const gates = new Map<string, { file: string; spec: GateSpec }>();
  const approvals = new Map<string, { file: string; spec: ApprovalPolicySpec }>();
  const profiles = new Map<string, TaskProfileSpec>();
  const profileFiles = new Map<string, string>();
  const runners = new Map<string, RunnerSpec>();
  const pools = new Map<string, PoolSpec>();
  const routers = new Map<string, { file: string; spec: ModelRouterSpec }>();
  let factory: { file: string; doc: Factory } | undefined;
  const schemaKinds = {
    WorkflowTemplate: "WorkflowTemplate",
    Gate: "Gate",
    ApprovalPolicy: "ApprovalPolicy",
    TaskProfile: "TaskProfile",
    Runner: "Runner",
    Pool: "Pool",
    ModelRouter: "ModelRouter",
    BenchmarkSuite: "BenchmarkSuite",
    Factory: "Factory",
  } as const;
  for (const document of documents) {
    const { file, data } = document;
    const kind = kindOf(data);
    if (kind === undefined || !(kind in schemaKinds)) {
      err(file, ["kind"], "unknown-kind", `unknown document kind ${JSON.stringify(kind)}`);
      continue;
    }
    const checked = validate(schemaKinds[kind as keyof typeof schemaKinds], data);
    if (!checked.ok) {
      for (const issue of checked.errors)
        err(file, issue.pointer.split("/").slice(1), "schema", issue.message);
      continue;
    }
    const name = nameOf(data) as string;
    const spec = (data as { spec: unknown }).spec;
    if (kind === "WorkflowTemplate")
      workflows.push({
        file,
        name,
        data,
        ...(document.typed === undefined ? {} : { typed: document.typed }),
        builtin: false,
      });
    else if (kind === "Gate") gates.set(name, { file, spec: spec as GateSpec });
    else if (kind === "ApprovalPolicy")
      approvals.set(name, { file, spec: spec as ApprovalPolicySpec });
    else if (kind === "TaskProfile") {
      profiles.set(name, (data as TaskProfile).spec);
      profileFiles.set(name, file);
    } else if (kind === "Runner") runners.set(name, (data as Runner).spec);
    else if (kind === "Pool") pools.set(name, (data as Pool).spec);
    else if (kind === "ModelRouter") {
      const routerSpec = (data as ModelRouter).spec;
      for (const issue of checkRouterExpressions(routerSpec, SAMPLE_WORK)) {
        err(file, issue.path, "router-cel", issue.message);
      }
      routers.set(name, { file, spec: routerSpec });
    } else if (kind === "BenchmarkSuite") {
      // Validated against BenchmarkSuite schema above; executed by @agentrail/evals.
    } else if (factory)
      err(file, [], "duplicate-factory", `a second factory.yaml (first: ${factory.file})`);
    else factory = { file, doc: data as Factory };
  }
  for (const [name, spec] of Object.entries(factory?.doc.spec.pools ?? {})) pools.set(name, spec);

  // 2. Built-in templates, unless the repository defines the same name and version.
  if (options.builtins !== false) {
    for (const t of builtinTemplates()) {
      const version = String(t.metadata.version);
      const shadowed = workflows.some(
        (w) =>
          w.name === t.metadata.name &&
          String((w.data as WorkflowDefinition).metadata.version) === version,
      );
      if (!shadowed)
        workflows.push({
          file: `builtin:${t.metadata.name}@${version}`,
          name: t.metadata.name,
          data: t,
          typed: integersAsBigint(t),
          builtin: true,
        });
    }
  }

  // 3. `extends:` resolved.
  const effective = resolveExtendsIn(workflows, (entry, p) => {
    if (p.severity === "error") err(entry.file, p.path, p.code, p.message);
    else if (p.code === "extends-unresolved")
      err(
        entry.file,
        p.path,
        p.code,
        `base template ${String((entry.data as Rec).extends)} was not found`,
      );
  });

  const factoryDefaults: Defaults = factory?.doc.spec.defaults ?? {};
  const routing: RoutingEntry[] = factory?.doc.spec.routing ?? [];
  const budgets: Budgets | undefined = factory?.doc.spec.budgets;
  const declaredRetention = factory?.doc.spec.retention;
  const retention = validRetention(declaredRetention) ? declaredRetention : undefined;
  if (
    factory &&
    retention &&
    !withinRetentionCeiling(retention, options.teamPolicy?.policy?.spec.retention)
  )
    err(
      factory.file,
      ["spec", "retention"],
      "retention_ceiling",
      "Repository retention exceeds the team policy.",
    );
  const compiled: CompiledWorkflow[] = [];
  const intake: IntakeMapping[] = (factory?.doc.spec.intake?.sources ?? []).map((s) => ({
    type: s.type,
    workflow: s.workflow,
    ...(s.id === undefined ? {} : { id: s.id }),
    ...(s.filter === undefined ? {} : { filter: s.filter }),
  }));

  // Every effective definition that is a valid workflow: what a spawn stage may name.
  const defined: Defined[] = [];
  for (const entry of workflows) {
    const eff = effective.get(entry);
    if (!eff?.complete) continue;
    const data = entry.data as Rec & { metadata: WorkflowDefinition["metadata"] };
    const resolved = {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: data.metadata,
      spec: eff.spec,
    } as WorkflowDefinition;
    const definition = options.configureWorkflow?.(resolved) ?? resolved;
    const checked = validate("WorkflowTemplate", definition);
    if (!checked.ok) {
      for (const issue of checked.errors)
        err(
          entry.file,
          issue.pointer.split("/").slice(1),
          "schema",
          `after extends: ${issue.message}`,
        );
      continue;
    }
    defined.push({ entry, definition });
  }
  checkSpawnCycles(defined, err);

  /** A workflow's `paramShape`: its typed params with `extends:` applied (`Context.paramShape`). */
  const paramShapeOf = (entry: Defined["entry"]): CelShape => {
    const typedParams = effective.get(entry)?.typed.params;
    return fromValue(isRec(typedParams) ? typedParams : {});
  };

  const leftOut: LeftOutBuiltin[] = [];
  const policyOn =
    options.teamPolicy !== undefined &&
    options.teamPolicy.version > 0 &&
    options.teamPolicy.policy !== undefined;
  for (const { entry, definition } of defined) {
    const before = errors.length;
    // A built-in under a team policy: its raises are held until it is known to be kept, since
    // one left out runs nothing the raises would apply to.
    const held: FloorRaise[] = [];
    const mayLeaveOut = entry.builtin && policyOn;
    const entryOptions: CompileOptions = mayLeaveOut
      ? { ...options, onFloor: (r) => held.push(r) }
      : options;
    const result = await compileOne(entry, definition, {
      paramShape: paramShapeOf(entry),
      paramShapeOf,
      workflows: defined,
      gates,
      approvals,
      profiles,
      profileFiles,
      runners,
      pools,
      routers,
      routing,
      factoryDefaults,
      ...(budgets === undefined ? {} : { budgets }),
      ...(retention && { retention }),
      ...(factory === undefined ? {} : { factoryFile: factory.file }),
      options: entryOptions,
      err: (path, code, message) => err(entry.file, path, code, message),
      errAt: err,
    });
    // What the policy refuses in the built-in's own file, the repository can't change: the
    // built-in is left out, with why, instead of failing every compile (P2-F82). A refusal at the
    // repository's own files (factory.yaml's defaults, a gate in .factory/gates/) stays an error,
    // and so does anything that isn't the policy's. The intake mapping stays, so what names the
    // built-in is refused with why.
    const added = errors.slice(before);
    options.onWorkflow?.({
      workflow: `${definition.metadata.name}@${definition.metadata.version}`,
      raises: result?.floors ?? [],
      errors: dedupe(added),
    });
    const own = mayLeaveOut
      ? added.filter((e) => e.file === entry.file && e.code.startsWith("team_policy_"))
      : [];
    if (own.length > 0) {
      errors.splice(before, added.length, ...added.filter((e) => !own.includes(e)));
      const left = leftOutBuiltin(entry.file, definition, dedupe(own), options);
      leftOut.push(left);
      options.onLeftOut?.(left);
    } else {
      for (const r of held) options.onFloor?.(r);
      if (result && errors.length === before) compiled.push(result);
    }
    for (const source of definition.spec.intake?.sources ?? [])
      intake.push({ type: source.type, workflow: definition.metadata.name });
  }

  if (errors.length > 0) return { ok: false, error: dedupe(errors) };
  return {
    ok: true,
    value: {
      workflows: compiled,
      intake,
      ...(leftOut.length === 0 ? {} : { leftOut }),
      get(name, version) {
        const matches = compiled.filter(
          (w) => w.pin.name === name && (version === undefined || w.pin.version === version),
        );
        return matches.sort((a, b) => b.pin.version - a.pin.version)[0];
      },
    },
  };
}

/** What a left-out built-in's warning and refusals say: the built-in, and each rule it breaks. */
function leftOutBuiltin(
  file: string,
  definition: WorkflowDefinition,
  refusals: CompileError[],
  options: CompileOptions,
): LeftOutBuiltin {
  const workflow = `${definition.metadata.name}@${definition.metadata.version}`;
  const label = options.policyLabel ?? `team policy v${options.teamPolicy?.version ?? 0}`;
  const shown = refusals
    .slice(0, 3)
    .map((e) => `${e.code}: ${e.message}`)
    .join("; ");
  const more = refusals.length > 3 ? `; and ${refusals.length - 3} more` : "";
  return {
    workflow,
    file,
    refusals,
    message: `the built-in workflow ${workflow} is left out under ${label}, which refuses it (${shown}${more}); a work item or intake source that names it is refused`,
  };
}

/** The same error reported twice (a factory.yaml default refused for every workflow): once. */
function dedupe(errors: CompileError[]): CompileError[] {
  const seen = new Set<string>();
  return errors.filter((e) => {
    const key = `${e.file}\n${e.path}\n${e.code}\n${e.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A workflow as `.factory/` defines it, `extends:` applied and its schema checked. */
type Defined = { entry: WorkflowEntry; definition: WorkflowDefinition };

const refOf = (d: Defined) => `${d.definition.metadata.name}@${d.definition.metadata.version}`;

/** The workflow a `WorkflowRef` names: that version, or the highest one of the name. */
function resolveWorkflow(defined: readonly Defined[], ref: string): Defined | undefined {
  const [name, version] = ref.split("@") as [string, string | undefined];
  return defined
    .filter(
      (d) =>
        d.definition.metadata.name === name &&
        (version === undefined || d.definition.metadata.version === Number(version)),
    )
    .sort((a, b) => b.definition.metadata.version - a.definition.metadata.version)[0];
}

/**
 * Workflows that spawn each other in a cycle don't compile (`SpawnLimits`): a child would spawn
 * its own ancestor's workflow, without end but for the depth limit. Each spawn stage on a cycle is
 * reported, with the cycle it closes.
 */
function checkSpawnCycles(
  defined: readonly Defined[],
  err: (file: string, path: ReadonlyArray<string | number>, code: string, message: string) => void,
) {
  const edges = new Map<Defined, { to: Defined; path: (string | number)[]; id: string }[]>();
  for (const d of defined) {
    const links: { to: Defined; path: (string | number)[]; id: string }[] = [];
    const visit = (stages: Stage[], prefix: (string | number)[]) => {
      for (const [i, s] of stages.entries()) {
        const path = [...prefix, i];
        if (s.kind === "loop") visit(s.body, [...path, "body"]);
        if (s.kind !== "spawn") continue;
        const to = resolveWorkflow(defined, s.template);
        if (to) links.push({ to, path, id: s.id });
      }
    };
    visit(d.definition.spec.stages, ["spec", "stages"]);
    edges.set(d, links);
  }
  /** The way from `from` back to `target`, when there is one. */
  const wayBack = (from: Defined, target: Defined, seen: Set<Defined>): Defined[] | undefined => {
    if (from === target) return [from];
    if (seen.has(from)) return undefined;
    seen.add(from);
    for (const edge of edges.get(from) ?? []) {
      const rest = wayBack(edge.to, target, seen);
      if (rest) return [from, ...rest];
    }
    return undefined;
  };
  for (const d of defined)
    for (const edge of edges.get(d) ?? []) {
      const back = wayBack(edge.to, d, new Set());
      if (!back) continue;
      err(
        d.entry.file,
        [...edge.path, "template"],
        "spawn-cycle",
        `stage ${edge.id} spawns ${refOf(edge.to)}, which leads back to this workflow: ${[d, ...back].map(refOf).join(" → ")}`,
      );
    }
}

type Context = {
  /**
   * The CEL type of this workflow's `params`, from its typed document with `extends:` applied
   * (`3` an `int`, `3.0` a `double`). From the plain data, where the reader gave no typed twin.
   */
  paramShape: CelShape;
  /** The same for another workflow of the factory: a spawned child's (`RunConfig.spawns`). */
  paramShapeOf: (entry: Defined["entry"]) => CelShape;
  /** Every valid workflow of the factory: what a spawn stage's `template` may name. */
  workflows: readonly Defined[];
  gates: Map<string, { file: string; spec: GateSpec }>;
  approvals: Map<string, { file: string; spec: ApprovalPolicySpec }>;
  profiles: Map<string, TaskProfileSpec>;
  profileFiles: Map<string, string>;
  runners: Map<string, RunnerSpec>;
  pools: Map<string, PoolSpec>;
  routers: Map<string, { file: string; spec: ModelRouterSpec }>;
  routing: RoutingEntry[];
  factoryDefaults: Defaults;
  budgets?: Budgets;
  retention?: Retention;
  factoryFile?: string;
  options: CompileOptions;
  err: (path: ReadonlyArray<string | number>, code: string, message: string) => void;
  /** An error in another file (factory.yaml, a gate's file). */
  errAt: (
    file: string,
    path: ReadonlyArray<string | number>,
    code: string,
    message: string,
  ) => void;
};

/** An agent stage's inline `approval:` becomes an approval stage right after it. */
function expandStages(stages: Stage[]): Stage[] {
  const out: Stage[] = [];
  for (const stage of stages) {
    if (stage.kind === "agent" && stage.approval !== undefined) {
      const { approval, ...agent } = stage;
      out.push(agent as Stage, {
        id: `${stage.id}_approval`,
        kind: "approval",
        policy: approval,
        ...(stage.when === undefined ? {} : { when: stage.when }),
      });
    } else if (stage.kind === "loop") out.push({ ...stage, body: expandStages(stage.body) });
    else out.push(stage);
  }
  return out;
}

async function compileOne(
  entry: WorkflowEntry,
  raw: WorkflowDefinition,
  ctx: Context,
): Promise<CompiledWorkflow | undefined> {
  const spec = raw.spec;
  const top = expandStages(spec.stages);
  const entries = top.flatMap((s, i) => [
    { stage: s, path: [i] as (string | number)[] },
    ...(s.kind === "loop" ? loopBody(s).map((stage, j) => ({ stage, path: [i, "body", j] })) : []),
  ]);
  const stages = entries.map(({ stage }) =>
    stage.kind === "spawn" ? scopedSpawnStage(stage, top) : stage,
  );
  const definition: WorkflowDefinition = { ...raw, spec: { ...spec, stages: top } };
  const artifacts: Record<string, ArtifactDecl> = spec.artifacts ?? {};
  const gates: Record<string, GateSpec> = {};
  const approvals: Record<string, ApprovalPolicySpec> = {};
  const agents: Record<string, AgentDefinition> = {};
  const profiles: Record<string, TaskProfileSpec> = {};
  const runners: Record<string, RunnerSpec> = {};
  const pools: Record<string, PoolSpec> = Object.fromEntries(ctx.pools);
  const spawns: NonNullable<RunConfig["spawns"]> = {};
  const at = (i: number, ...rest: Array<string | number>) => [
    "spec",
    "stages",
    ...(entries[i]?.path ?? [i]),
    ...rest,
  ];

  // Stage ids are unique (expanded approval stages included).
  const seen = new Set<string>();
  const fanouts = top.filter((s) => s.kind === "fanout").length;
  let fanoutsSeen = 0;
  stages.forEach((s, i) => {
    if (s.kind === "loop") {
      if (!boundedLoop(s))
        ctx.err(
          at(i, "max_iterations"),
          "loop-bound",
          "A loop requires a positive max_iterations.",
        );
      if (entries[i]?.path.length !== 1)
        ctx.err(at(i, "kind"), "nested-loop", "Nested loops cannot be dispatched.");
      if (s.body.filter((b) => b.kind === "fanout").length > 1)
        ctx.err(at(i, "body"), "one-fanout", "A loop body may contain one fanout.");
      const limits = loopLimits(s, { ...ctx.factoryDefaults.limits, ...spec.defaults?.limits });
      if (!Object.values(limits).every((n) => Number.isFinite(n) && n > 0))
        ctx.err(at(i), "loop-budget", "A loop requires finite positive cost and time limits.");
    }
    if (s.kind === "wait") {
      if (
        (s.calendar || s.until === "calendar.in_window") &&
        !(s.calendar && s.until === "calendar.in_window")
      )
        ctx.err(
          at(i, "until"),
          "calendar-binding",
          "A calendar wait requires a named calendar and until: calendar.in_window.",
        );
      if (s.calendar && s.on_timeout === "continue")
        ctx.err(
          at(i, "on_timeout"),
          "calendar-timeout",
          "A calendar wait cannot continue outside its window.",
        );
      for (const field of ["for", "timeout"] as const) {
        const duration = s[field];
        if (duration && (parseDuration(duration) ?? Infinity) > 8e15)
          ctx.err(at(i, field), "wait-duration", "The wait deadline must fit in a UTC timestamp.");
      }
    }
    if (s.kind === "fanout" && entries[i]?.path.length === 1 && ++fanoutsSeen > 1)
      ctx.err(
        at(i, "kind"),
        "one-fanout",
        `stage ${s.id} is a second fanout: a workflow has one, since every fanout's branches push to factory/<run>/b<n>`,
      );
    if (fanouts > 0 && BRANCH.test(s.id))
      ctx.err(
        at(i, "id"),
        "reserved-stage-id",
        `stage id ${s.id} is a fanout branch's name; its ref would be a branch's`,
      );
    if (seen.has(s.id)) ctx.err(at(i, "id"), "duplicate-stage", `stage id ${s.id} is used twice`);
    seen.add(s.id);
  });

  const gate = (name: string, path: Array<string | number>) => {
    const own = spec.gates?.[name];
    const found = own ?? ctx.gates.get(name)?.spec;
    if (found === undefined)
      ctx.err(path, "unknown-gate", `gate ${name} is not defined in spec.gates or .factory/gates/`);
    else gates[name] = found;
  };
  const approval = (name: string, path: Array<string | number>) => {
    const found = spec.approvals?.[name] ?? ctx.approvals.get(name)?.spec;
    if (found === undefined)
      ctx.err(
        path,
        "unknown-approval",
        `approval policy ${name} is not defined in spec.approvals or .factory/approvals/`,
      );
    else {
      approvals[name] = found;
      const binds = Array.isArray(found.binds_to) ? found.binds_to : [found.binds_to];
      for (const b of binds)
        if (!(b in artifacts))
          ctx.err(
            path,
            "unknown-artifact",
            `approval policy ${name} binds to ${b}, which spec.artifacts doesn't declare`,
          );
    }
  };
  const runner = (name: string | undefined, path: Array<string | number>) => {
    if (name === undefined) {
      ctx.err(
        path,
        "no-runner",
        "no runner: set the stage's runner, the workflow's defaults.runner or factory.yaml's defaults.runner",
      );
      return;
    }
    const found = ctx.runners.get(name);
    if (found === undefined)
      ctx.err(path, "unknown-runner", `runner ${name} is not defined in .factory/runners/`);
    else {
      runners[name] = found;
      if (found.pool !== undefined && !(found.pool in pools))
        ctx.err(
          path,
          "unknown-pool",
          `runner ${name} is pinned to pool ${found.pool}, which isn't defined`,
        );
    }
  };

  /**
   * An agent stage's body: its outputs and inputs declared, its agent, runner and profile found.
   * `path` points into the document: the stage itself, or a fanout's `stage`; `idPath` is where
   * a missing agent named after the stage points.
   */
  const agentBody = async (
    stage: AgentStage,
    stageIndex: number,
    path: (...rest: Array<string | number>) => Array<string | number>,
    idPath: Array<string | number>,
  ) => {
    for (const [j, out] of stage.outputs.entries())
      if (!(out in artifacts))
        ctx.err(
          path("outputs", j),
          "unknown-artifact",
          `output ${out} isn't declared in spec.artifacts`,
        );
    for (const [j, input] of (stage.inputs ?? []).entries()) {
      const { name, producer } = splitOutputRef(input);
      if (
        name === "best" &&
        producer &&
        stages.slice(0, stageIndex).some((s) => s.kind === "loop" && s.id === producer)
      )
        continue;
      if (!(name in artifacts)) {
        ctx.err(
          path("inputs", j),
          "unknown-artifact",
          `input ${input} isn't declared in spec.artifacts`,
        );
        continue;
      }
      if (producer === undefined) continue;
      const sourceIndex = stages.findIndex((s) => s.id === producer);
      const source = stages[sourceIndex];
      if (source === undefined) {
        ctx.err(path("inputs", j), "unknown-stage", `input ${input} names no stage ${producer}`);
        continue;
      }
      if (sourceIndex >= stageIndex) {
        ctx.err(path("inputs", j), "input-order", `input ${input} must name an earlier stage`);
        continue;
      }
      const outputs =
        source.kind === "agent" || source.kind === "gate"
          ? source.outputs
          : source.kind === "fanout"
            ? source.stage.outputs
            : undefined;
      if (!outputs?.includes(name))
        ctx.err(
          path("inputs", j),
          "unknown-output",
          `input ${input} names ${name}, which stage ${producer} doesn't output`,
        );
    }
    const name = stage.agent ?? stage.id;
    const loaded = await ctx.options.loadAgent(name);
    if (!loaded.ok)
      ctx.err(
        stage.agent === undefined ? idPath : path("agent"),
        "unknown-agent",
        `agent ${name}: ${loaded.error.message}`,
      );
    else agents[name] = loaded.value;
    const runnerName = stage.runner ?? spec.defaults?.runner ?? ctx.factoryDefaults.runner;
    runner(runnerName, stage.runner === undefined ? idPath : path("runner"));
    const profile = stage.profile ?? (loaded.ok ? loaded.value.meta.profile : undefined);
    if (profile !== undefined && !isTemplate(profile)) {
      const found = ctx.profiles.get(profile);
      if (found === undefined)
        ctx.err(
          path("profile"),
          "unknown-profile",
          `task profile ${profile} is not defined in .factory/profiles/`,
        );
      else profiles[profile] = found;
    }
  };

  /** A fanout's gates, selection, partitions and merge (stage.schema.json, `FanoutStage`). */
  const checkFanout = (
    stage: FanoutStage,
    path: (...rest: Array<string | number>) => Array<string | number>,
  ) => {
    for (const [j, g] of (stage.gates ?? []).entries()) gate(g, path("gates", j));
    for (const [j, g] of (stage.integrate?.gates ?? []).entries())
      gate(g, path("integrate", "gates", j));
    const select = stage.select;
    // A metric is `<gate>.<metric>` of one of the fanout's gates, or the change's `diff.*`.
    const ownGates = new Set([...(stage.gates ?? []), "diff"]);
    const metric = (objective: string, where: Array<string | number>) => {
      const gateName = objective.replace(/^-/, "").split(".")[0] as string;
      if (!ownGates.has(gateName))
        ctx.err(
          where,
          "unknown-metric",
          `${objective} names gate ${gateName}, which isn't one of ${stage.id}'s gates (or diff)`,
        );
    };
    if (select?.strategy === "best_by" && select.by !== undefined)
      metric(select.by, path("select", "by"));
    if (select?.strategy === "pareto")
      for (const [j, o] of (select.objectives ?? []).entries())
        metric(o, path("select", "objectives", j));
    if (select?.strategy === "judge" && select.judge !== undefined) {
      gate(select.judge, path("select", "judge"));
      const kind = gates[select.judge]?.kind;
      if (kind !== undefined && kind !== "llm_judge")
        ctx.err(
          path("select", "judge"),
          "judge-not-llm",
          `select.judge names ${select.judge}, a ${kind} gate; a judge is an llm_judge gate`,
        );
    }
    // A person's answer names one branch, and the kept branch's outputs become the run's
    // (P2-R3a M4): a person's pick keeps exactly one.
    if (select?.strategy === "human" && select.keep !== undefined && select.keep !== 1)
      ctx.err(
        path("select", "keep"),
        "select-keep",
        `select.keep is ${select.keep}, but with strategy human a person picks one branch: keep is 1`,
      );
    else if (select?.keep !== undefined && stage.width !== undefined && select.keep > stage.width)
      ctx.err(
        path("select", "keep"),
        "select-keep",
        `select.keep is ${select.keep}, more than the ${stage.width} branches`,
      );
    const changes = stage.stage.outputs.filter((o) => artifacts[o]?.type === "git/change");
    if ((branchGates(stage).length > 0 || stage.partitions !== undefined) && changes.length !== 1)
      ctx.err(
        path("stage", "outputs"),
        "fanout-needs-change",
        `${stage.id}'s branches must output exactly one git/change: ${stage.partitions ? "integrate merges them" : "their gates run on it"}`,
      );
    const ids = new Set<string>();
    const partitions = stage.partitions ?? [];
    for (const [j, partition] of partitions.entries()) {
      if (ids.has(partition.id))
        ctx.err(
          path("partitions", j, "id"),
          "duplicate-partition",
          `partition ${partition.id} is named twice`,
        );
      ids.add(partition.id);
      const invalid = parseGlobs(partition.paths).invalid;
      for (const bad of invalid)
        ctx.err(
          path("partitions", j, "paths"),
          "invalid-glob",
          `partition ${partition.id}'s path ${bad.pattern}: ${bad.error}`,
        );
      // Each path belongs to one partition (P2-R3a H7): a glob that may match a path an earlier
      // partition's glob matches is refused. "May": only globs provably disjoint pass. An
      // invalid glob is reported as such, above, and compared with nothing.
      const valid = (globs: readonly string[]) => parseGlobs(globs).globs.map((g) => g.pattern);
      const own = new Set(valid(partition.paths));
      for (const [k, glob] of partition.paths.entries()) {
        if (!own.has(glob)) continue;
        const earlier = partitions
          .slice(0, j)
          .flatMap((p) => valid(p.paths).map((g) => ({ id: p.id, glob: g })))
          .find((x) => globsMayOverlap(x.glob, glob));
        if (earlier)
          ctx.err(
            path("partitions", j, "paths", k),
            "partition-overlap",
            `partition ${partition.id}'s path ${glob} can match a path that partition ${earlier.id}'s ${earlier.glob} matches; each path belongs to one partition`,
          );
      }
    }
  };

  for (const [i, stage] of stages.entries()) {
    if (stage.kind === "agent") {
      await agentBody(stage, i, (...rest) => at(i, ...rest), at(i, "id"));
      for (const [j, g] of (stage.gates ?? []).entries()) gate(g, at(i, "gates", j));
      if (
        stage.on_gate_fail &&
        !stages.some((s) => s.id === stage.on_gate_fail?.feedback_to && s.kind === "agent")
      )
        ctx.err(
          at(i, "on_gate_fail", "feedback_to"),
          "unknown-stage",
          `feedback_to names ${stage.on_gate_fail.feedback_to}, which isn't an agent stage`,
        );
    } else if (stage.kind === "fanout") {
      await agentBody(
        { ...stage.stage, id: stage.id, kind: "agent" } as AgentStage,
        i,
        (...rest) => at(i, "stage", ...rest),
        at(i, "id"),
      );
      checkFanout(stage, (...rest) => at(i, ...rest));
    } else if (stage.kind === "gate") {
      const gateRunner = stage.runner ?? spec.defaults?.runner ?? ctx.factoryDefaults.runner;
      if (stage.runner || gateRunner === "bench") runner(gateRunner, at(i, "runner"));
      for (const [j, g] of stage.gates.entries()) gate(g, at(i, "gates", j));
      // A gate stage publishes its outputs from its gates' reports (issue #384): content
      // artifacts the workflow declares, never a change, which only an agent writes.
      for (const [j, out] of (stage.outputs ?? []).entries()) {
        const declared = Object.hasOwn(artifacts, out) ? artifacts[out] : undefined;
        if (declared === undefined)
          ctx.err(
            at(i, "outputs", j),
            "unknown-artifact",
            `output ${out} isn't declared in spec.artifacts`,
          );
        else if (NOT_GATE_OUTPUTS.has(declared.type))
          ctx.err(
            at(i, "outputs", j),
            "gate-output-type",
            `gate stage ${stage.id} can't output ${out}: a gate stage publishes reports, not a ${declared.type}`,
          );
      }
    } else if (stage.kind === "spawn") {
      const target = resolveWorkflow(ctx.workflows, stage.template);
      if (!target)
        ctx.err(
          at(i, "template"),
          "unknown-workflow",
          `stage ${stage.id} spawns ${stage.template}, which isn't a workflow of this factory`,
        );
      else {
        const params = paramTypes(target.definition.spec.params);
        // Only where the values alone type the params differently, like `RunConfig.paramShape`.
        const shape = ctx.paramShapeOf(target.entry);
        const paramShape =
          canonical(shape) === canonical(fromValue(target.definition.spec.params ?? {}))
            ? undefined
            : shape;
        const bad = paramProblem(stage.params, params, paramShape);
        if (bad)
          ctx.err(
            at(i, "params"),
            "spawn-params",
            `${refOf(target)} is spawned with params: ${bad}`,
          );
        const inputs = compileSpawnInputs(
          stage.inputs ?? [],
          artifacts,
          stages.slice(0, i),
          target.definition.spec.inputs,
        );
        if (!inputs.ok) ctx.err(at(i, "inputs"), "unsupported-spawn-inputs", inputs.error.message);
        spawns[stage.id] = {
          workflow: refOf(target),
          params,
          ...(paramShape === undefined ? {} : { paramShape }),
          ...(inputs.ok && inputs.value.length ? { inputs: inputs.value } : {}),
        };
      }
      if (stage.from !== undefined) {
        // `<output>`, or `<stage>.<output>`: a task list an earlier agent stage submits. Read as
        // the decider reads it when the stage plans (`taskSource`, P2-F77 M4).
        const { name, producer } = taskSource(stage.from);
        const producers = stages
          .slice(0, i)
          .filter(
            (s): s is AgentStage =>
              s.kind === "agent" &&
              s.outputs.includes(name) &&
              (producer === undefined || s.id === producer),
          );
        if (artifacts[name]?.type !== TASKS_TYPE)
          ctx.err(
            at(i, "from"),
            "spawn-from",
            `stage ${stage.id} spawns from ${stage.from}, which isn't a ${TASKS_TYPE} artifact of spec.artifacts`,
          );
        else if (producers.length === 0)
          ctx.err(
            at(i, "from"),
            "spawn-from",
            `stage ${stage.id} spawns from ${stage.from}, which no earlier agent stage outputs`,
          );
      }
    } else if (stage.kind === "approval") {
      if (isTemplate(stage.policy)) {
        // Any policy the template can name: every policy the workflow and .factory/ define.
        for (const name of Object.keys(spec.approvals ?? {})) approval(name, at(i, "policy"));
        for (const [name, { spec: p }] of ctx.approvals) approvals[name] ??= p;
      } else approval(stage.policy, at(i, "policy"));
    } else if (stage.kind === "effect") {
      if (ctx.options.effectors && !ctx.options.effectors.includes(stage.effector))
        ctx.err(
          at(i, "effector"),
          "unknown-effector",
          `effector ${stage.effector} isn't installed`,
        );
      if (
        stage.input !== undefined &&
        !(stage.input in artifacts) &&
        !stages.slice(0, i).some((s) => s.kind === "loop" && stage.input === s.id + ".best")
      )
        ctx.err(
          at(i, "input"),
          "unknown-artifact",
          `input ${stage.input} isn't declared in spec.artifacts`,
        );
      for (const [j, g] of (stage.preconditions ?? []).entries())
        gate(g, at(i, "preconditions", j));
    } else if (stage.kind === "verify_live") {
      for (const [j, g] of stage.gates.entries()) {
        gate(g, at(i, "gates", j));
        // Live gates read the forge's checks on the commit that landed (P1-33).
        const kind = gates[g]?.kind;
        if (kind !== undefined && !LIVE_GATE_KINDS.includes(kind))
          ctx.err(
            at(i, "gates", j),
            "unsupported-live-gate",
            `gate ${g} is ${kind}; verify_live watches builtin.required_checks and external_check gates`,
          );
      }
      if (!stages.slice(0, i).some((s) => s.kind === "effect"))
        ctx.err(
          at(i, "kind"),
          "verify-live-first",
          `stage ${stage.id} watches a merged change, so an effect stage must come before it`,
        );
    }
  }
  // Every task profile is a candidate for a stage that names none (its `match` picks it).
  for (const [name, p] of ctx.profiles) profiles[name] ??= p;
  checkWorkflowProfiles(spec.profiles, stages, agents, ctx, at);
  if (
    stages.some((s) => s.kind === "agent" || s.kind === "fanout") &&
    Object.keys(pools).length === 0
  )
    ctx.err(
      ["spec", "stages"],
      "no-pool",
      "no pool: factory.yaml defines none, so agent stages have nowhere to run",
    );

  // Expressions type-check against the run-time declarations.
  const allArtifacts = Object.fromEntries(
    Object.entries(artifacts).map(([n, d]) => [
      n,
      d.schema === undefined ? {} : { schema: d.schema },
    ]),
  );
  const scope = scopeOf({
    workItem: SAMPLE_WORK,
    params: spec.params ?? {},
    paramShape: ctx.paramShape,
    artifacts: allArtifacts,
  });
  for (const [i, rule] of (spec.risk?.classify ?? []).entries()) {
    const c = checkCel(rule.when, scope);
    if (!c.ok) ctx.err(["spec", "risk", "classify", i, "when"], "cel", c.error);
  }
  for (const [i, stage] of stages.entries()) {
    if (stage.kind === "loop") {
      const c = checkCel(stage.until, loopScope(scope, stage.id, 1, 0));
      if (!c.ok) ctx.err(at(i, "until"), "cel", c.error);
    }
    if (stage.kind === "wait" && !stage.calendar) {
      const parent = entries[i]?.path.length === 3 ? stage.id.split(".")[0] : undefined;
      const base = parent ? loopScope(scope, parent, 1, 0) : scope;
      const expression = stage.until ?? stage.event?.when;
      if (expression) {
        const checked = checkCel(expression, waitScope(base, stage.event ? {} : undefined));
        if (!checked.ok)
          ctx.err(at(i, ...(stage.event ? ["event", "when"] : ["until"])), "cel", checked.error);
      }
    }
    if (stage.when !== undefined) {
      const parent = entries[i]?.path.length === 3 ? stage.id.split(".")[0] : undefined;
      const c = checkCel(stage.when, parent ? loopScope(scope, parent, 1, 0) : scope);
      if (!c.ok) ctx.err(at(i, "when"), "cel", c.error);
    }
  }

  const pin: TemplatePin = {
    name: raw.metadata.name,
    version: raw.metadata.version,
    digest: digestOf(definition),
  };

  // Team policy floors (ADR-0019 §4): raised in copies of what the run reads, or refused.
  const view = ctx.options.teamPolicy;
  let floored: Pick<RunConfig, "teamPolicy" | "policy" | "floors" | "harnessModels"> = {};
  let effectiveDefinition = definition;
  let effectiveGates = gates;
  let effectiveApprovals = approvals;
  let effectiveProfiles = profiles;
  if (view !== undefined && view.version > 0 && view.policy !== undefined && view.digest) {
    const teamPolicy = { version: view.version, digest: view.digest };
    const out = applyFloors({
      pin: teamPolicy,
      spec: view.policy.spec,
      ...(ctx.options.policyLabel === undefined ? {} : { label: ctx.options.policyLabel }),
      workflowFile: entry.file,
      stages,
      stagePath: at,
      artifacts,
      ...(spec.defaults === undefined ? {} : { workflowDefaults: spec.defaults }),
      factoryDefaults: ctx.factoryDefaults,
      ...(ctx.factoryFile === undefined ? {} : { factoryFile: ctx.factoryFile }),
      ...(spec.autonomy === undefined ? {} : { autonomy: spec.autonomy }),
      gates,
      gateAt: (name) =>
        spec.gates?.[name] !== undefined
          ? { file: entry.file, path: ["spec", "gates", name] }
          : { file: ctx.gates.get(name)?.file ?? entry.file, path: ["spec"] },
      approvals,
      approvalAt: (name) =>
        spec.approvals?.[name] !== undefined
          ? { file: entry.file, path: ["spec", "approvals", name] }
          : { file: ctx.approvals.get(name)?.file ?? entry.file, path: ["spec"] },
      agents,
      profiles,
      profileAt: (name) => ({
        file: ctx.profileFiles.get(name) ?? entry.file,
        path: ["metadata", "name"],
      }),
      ...(ctx.options.harnessModel === undefined ? {} : { harnessModel: ctx.options.harnessModel }),
    });
    for (const r of out.raises) ctx.options.onFloor?.(r);
    for (const r of out.refusals) ctx.errAt(r.file, r.path, r.code, r.message);
    effectiveGates = out.gates;
    effectiveApprovals = out.approvals;
    effectiveProfiles = out.profiles;
    // The definition the run reads carries the raised values too (its inline gates and
    // approvals, and its autonomy). The template pin stays the repository's template.
    const ownSpec = definition.spec;
    effectiveDefinition = {
      ...definition,
      spec: {
        ...ownSpec,
        ...(ownSpec.gates === undefined
          ? {}
          : {
              gates: Object.fromEntries(
                Object.entries(ownSpec.gates).map(([n, g]) => [n, out.gates[n] ?? g]),
              ),
            }),
        ...(ownSpec.approvals === undefined
          ? {}
          : {
              approvals: Object.fromEntries(
                Object.entries(ownSpec.approvals).map(([n, a]) => [n, out.approvals[n] ?? a]),
              ),
            }),
        ...(out.autonomy === undefined ? {} : { autonomy: out.autonomy }),
      },
    };
    floored = {
      teamPolicy,
      policy: view.policy.spec,
      ...(out.raises.length === 0 ? {} : { floors: out.raises }),
      ...(out.harnessModels === undefined ? {} : { harnessModels: out.harnessModels }),
    };
  }
  const classes: Record<string, string> = Object.create(null);
  const floors = floored.policy?.floors;
  if (floors?.calendar_protection) {
    for (const id of unguardedCalendarEffects(top, floors, (effector) => {
      const classification = ctx.options.effectClass?.(effector);
      if (classification) classes[effector] = classification;
      return classification;
    }))
      ctx.err(
        ["spec", "stages"],
        "team_policy_calendar",
        `Effect stage ${id} needs a trusted classification and a preceding unconditional wait on its required calendar.`,
      );
  }
  const extendsRef =
    typeof (entry.data as Rec).extends === "string" ? ((entry.data as Rec).extends as string) : "";
  const isMetaWorkflow =
    effectiveDefinition.metadata.name === "meta.improve" ||
    extendsRef === "meta.improve" ||
    extendsRef.startsWith("meta.improve@") ||
    Object.values(effectiveGates).some((g) => g.kind === "builtin.no_loosening");
  if (isMetaWorkflow && effectiveDefinition.spec.autonomy !== undefined) {
    ctx.err(
      ["spec", "autonomy"],
      "meta_autonomy_forbidden",
      "Workflow meta.improve (and any extending or no_loosening workflow) cannot declare autonomy; factory configuration changes always require human CODEOWNERS approval.",
    );
  }
  const workflowRouters: Record<string, ModelRouterSpec> = {};
  const useRouter = (
    name: string | undefined,
    file: string,
    path: ReadonlyArray<string | number>,
  ) => {
    if (name === undefined) return;
    const found = ctx.routers.get(name);
    if (!found) {
      ctx.errAt(
        file,
        path,
        "unknown-router",
        `unknown model router ${JSON.stringify(name)}: no file in .factory/routers/ defines it`,
      );
      return;
    }
    workflowRouters[name] = found.spec;
  };
  if (ctx.factoryDefaults.model !== undefined && ctx.factoryDefaults.router !== undefined) {
    ctx.errAt(
      ctx.factoryFile ?? entry.file,
      ["spec", "defaults", "router"],
      "model-and-router",
      "factory defaults cannot set both 'model' and 'router'",
    );
  }
  useRouter(ctx.factoryDefaults.router, ctx.factoryFile ?? entry.file, [
    "spec",
    "defaults",
    "router",
  ]);
  if (spec.defaults?.model !== undefined && spec.defaults?.router !== undefined) {
    ctx.err(
      ["spec", "defaults", "router"],
      "model-and-router",
      "workflow spec.defaults cannot set both 'model' and 'router'",
    );
  }
  useRouter(spec.defaults?.router, entry.file, ["spec", "defaults", "router"]);
  for (const [name, agent] of Object.entries(agents)) {
    if (agent.meta.model !== undefined && agent.meta.router !== undefined) {
      ctx.errAt(
        `.factory/agents/${name}.md`,
        ["router"],
        "model-and-router",
        `agent ${name} cannot set both 'model' and 'router'`,
      );
    }
    useRouter(agent.meta.router, `.factory/agents/${name}.md`, ["router"]);
  }
  for (const [i, s] of stages.entries()) {
    const body =
      s.kind === "agent"
        ? { item: s, prefix: [] as string[] }
        : s.kind === "fanout"
          ? { item: s.stage, prefix: ["stage"] as string[] }
          : undefined;
    if (!body) continue;
    if (body.item.model !== undefined && body.item.router !== undefined) {
      ctx.err(
        at(i, ...body.prefix, "router"),
        "model-and-router",
        `stage ${s.id} cannot set both 'model' and 'router'`,
      );
    }
    useRouter(body.item.router, entry.file, at(i, ...body.prefix, "router"));
  }
  const policyAllow = floored.policy?.allow;
  if (policyAllow !== undefined) {
    const pLabel = ctx.options.policyLabel ?? `team policy v${floored.teamPolicy?.version ?? 0}`;
    for (const [routerName, routerSpec] of Object.entries(workflowRouters)) {
      const routerFile = ctx.routers.get(routerName)?.file ?? entry.file;
      for (const issue of checkRouterPolicy(routerName, routerSpec, policyAllow, pLabel)) {
        ctx.errAt(routerFile, issue.path, issue.code, issue.message);
      }
    }
  }
  const config: RunConfig = {
    ...(Object.keys(classes).length > 0 && { effectClasses: classes }),
    pin,
    source: {
      file: entry.file,
      ...(typeof (entry.data as Rec).extends === "string"
        ? { extends: (entry.data as Rec).extends as string }
        : {}),
    },
    definition: effectiveDefinition,
    gates: effectiveGates,
    approvals: effectiveApprovals,
    agents,
    profiles: effectiveProfiles,
    runners,
    pools,
    ...(Object.keys(workflowRouters).length === 0 ? {} : { routers: workflowRouters }),
    routing: ctx.routing,
    factoryDefaults: ctx.factoryDefaults,
    ...(ctx.budgets === undefined ? {} : { budgets: ctx.budgets }),
    ...(ctx.retention && { retention: ctx.retention }),
    ...floored,
    ...(Object.keys(spawns).length === 0 ? {} : { spawns }),
    ...(canonical(ctx.paramShape) === canonical(fromValue(effectiveDefinition.spec.params ?? {}))
      ? {}
      : { paramShape: ctx.paramShape }),
  };
  return { ...config, configDigest: configDigestOf(config) };
}

/**
 * A workflow's `spec.profiles` (ADR-0019 §7): each name is a defined profile, and a stage or
 * agent that names a profile as a literal names one of them.
 */
function checkWorkflowProfiles(
  listed: readonly string[] | undefined,
  stages: readonly Stage[],
  agents: Readonly<Record<string, AgentDefinition>>,
  ctx: Context,
  at: (i: number, ...rest: Array<string | number>) => Array<string | number>,
) {
  if (listed === undefined) return;
  for (const [j, name] of listed.entries())
    if (!ctx.profiles.has(name))
      ctx.err(
        ["spec", "profiles", j],
        "unknown-profile",
        `spec.profiles names ${name}, which isn't defined in .factory/profiles/`,
      );
  for (const [i, stage] of stages.entries()) {
    const body =
      stage.kind === "agent"
        ? stage
        : stage.kind === "fanout"
          ? { ...stage.stage, id: stage.id }
          : undefined;
    if (body === undefined) continue;
    const prefix = stage.kind === "fanout" ? ["stage"] : [];
    const agentName = body.agent ?? stage.id;
    const named = body.profile ?? agents[agentName]?.meta.profile;
    if (named === undefined || isTemplate(named) || listed.includes(named)) continue;
    ctx.err(
      at(i, ...prefix, body.profile === undefined ? "id" : "profile"),
      "profile-not-listed",
      `${body.profile === undefined ? `agent ${agentName}'s` : `stage ${stage.id}'s`} task profile ${named} isn't one of the workflow's spec.profiles (${listed.join(", ")})`,
    );
  }
}

/** The digest of a run configuration: SHA-256 of its canonical JSON, as the blob store hashes it. */
export function configDigestOf(config: RunConfig): string {
  return hashBytes(canonical(config));
}

/** The canonical bytes to store a run configuration under its digest. */
export function configBytes(config: RunConfig): string {
  return canonical(config);
}

/** Parses stored configuration bytes back, checking they match `digest`. */
export function parseConfig(
  bytes: Uint8Array | string,
  digest: string,
): CompiledWorkflow | undefined {
  const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
  if (hashBytes(text) !== digest) return undefined;
  const config = JSON.parse(text) as RunConfig;
  return { ...config, configDigest: digest };
}

/** An agent stage in a compiled workflow. */
export type AgentStageDef = AgentStage;
