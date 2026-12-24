/**
 * Phase 4 domain packs in `factory up --agents` (#384): which domain gates and effectors the
 * compiled workflows use, and what each needs before it can run.
 *
 * The decision comes from the workflows themselves (their gate kinds and effect stages), not
 * from `.factory/factory.lock` alone, so a pack workflow copied in by hand is held to the same
 * rules as one `factory pack add` installed. The lock only says how a pack got there.
 *
 * Every domain gate and effector reaches an outside system through a port: a broker, an
 * evidence source, a bench provider. The packaged CLI has none of them yet, so the ports come
 * only from `AgentsRuntime.domains`, from a host that embeds `factory up`. What is missing
 * decides what happens, whatever the pack:
 *
 * | Missing port | What happens |
 * |---|---|
 * | an effector's (devops, sre, pm, design) | startup is refused, naming the pack, workflow, stage and port, as before #384: compile refused the unknown effector |
 * | a gate's (any pack) | a startup warning with the same detail, and the workflow starts, as before #384. When a run reaches the gate it errors, with the gate's enforcement: see `gateConsequence` |
 *
 * An effect stage's preconditions (devops' `base_unchanged_since_plan`) are never evaluated by
 * the engine, so each domain one is warned about whether or not its port is supplied: the
 * effect runs without that check.
 *
 * A port with a required member missing or null, nested ones included, or of the wrong type
 * (a method that isn't a function), counts as missing, and says which, by path. Every
 * complete port is registered, and its effector joins the compile catalog, even when no
 * current workflow uses it: a run pins its workflow's version, so after a restart it may need
 * an effector `.factory/` no longer names. An unknown or incomplete port is reported, never
 * silently dropped. With no domain workflow and no ports, nothing here changes what
 * `factory up` registers.
 */
import {
  createDesignPublicationEffector,
  createDevOpsGateEvaluator,
  createPmTrackerEffector,
  createRunbookEffector,
  createTerraformApplyEffector,
  type DesignPublicationAdapter,
  type PmTrackerBroker,
  type PmVerifyIssueSet,
  type RunbookBroker,
  type TerraformApplyOptions,
} from "@agentrail/effectors";
import { createMetaStageEvaluator, createNoLooseningEvaluator } from "@agentrail/evals";
import type { GateEvaluator } from "@agentrail/gates";
import {
  createDesignGateEvaluator,
  createPmGateEvaluators,
  type DesignEvidenceSource,
} from "@agentrail/verifier";
import type { DomainEvaluatorsInput } from "@agentrail/verify";
import type { CompiledFactory, Effector, FactoryDocument } from "@agentrail/workflow";

/** What a host embedding `factory up` supplies for the domain packs its workflows use. */
export type DomainPorts = {
  devops?: {
    /** `builtin.devops_opa`, `_checkov`, `_infracost_budget`, `_base_unchanged`. */
    savedPlan?: Parameters<typeof createDevOpsGateEvaluator>[0];
    /** `terraform.apply`. */
    apply?: TerraformApplyOptions<unknown>;
  };
  sre?: {
    /** `builtin.citations_resolve`. */
    citations?: NonNullable<DomainEvaluatorsInput["sre"]>["citations"];
    /** `builtin.runbook_dry_run`. */
    runbookDryRun?: NonNullable<DomainEvaluatorsInput["sre"]>["runbookDryRun"];
    /** `builtin.sre_handoff_secret_scan`. */
    handoffScan?: NonNullable<DomainEvaluatorsInput["sre"]>["handoffScan"];
    /** `runbook.exec`. */
    runbook?: RunbookBroker;
  };
  pm?: {
    /** `builtin.pm_spec`, `builtin.pm_issue_set`: the run's current spec hash. */
    specHash?: Parameters<typeof createPmGateEvaluators>[0];
    /** `pm.create_tracker_issues`. */
    tracker?: { broker: PmTrackerBroker; verifyIssueSet: PmVerifyIssueSet };
  };
  design?: {
    /** `builtin.design_visual_diff`, `_axe`, `_token_lint`. */
    evidence?: DesignEvidenceSource;
    /** `design.publish`. */
    publication?: DesignPublicationAdapter;
  };
  perf?: {
    /** `builtin.differential_test`, `bench_compare`, `guard_metrics`. */
    bench?: DomainEvaluatorsInput["perf"];
  };
  meta?: {
    /** `builtin.ledger_mine`, `builtin.replay_eval`. */
    stages?: Parameters<typeof createMetaStageEvaluator>[0];
    /** `builtin.no_loosening`. */
    noLoosening?: {
      read: Parameters<typeof createNoLooseningEvaluator>[0];
      selected: Parameters<typeof createNoLooseningEvaluator>[1];
    };
  };
};

type Pack = keyof DomainPorts;

/**
 * What a port, or one of its members, must be: a function, any value but null, or an object
 * with these required members. Members are read as properties, so a class instance's
 * prototype methods count.
 */
type Need = "function" | "value" | { readonly [member: string]: Need };
const fn = "function";

/** Each port, and what it must hold: the required members its factory calls or reads. */
const PORTS: Readonly<Record<string, Need>> = {
  "devops.savedPlan": fn,
  "devops.apply": {
    read: fn,
    verifier: { locks: { providers: {}, modules: {} }, monthlyBudgetUsd: "value", run: fn },
    current: fn,
    broker: { lookup: fn, submit: fn },
    run: fn,
  },
  "sre.citations": { incident: fn, call: fn },
  "sre.runbookDryRun": fn,
  "sre.handoffScan": { schemaDigest: "value", scanner: { open: fn, record: fn } },
  "sre.runbook": { withSubmission: fn },
  "pm.specHash": fn,
  "pm.tracker": { broker: { withDispatch: fn }, verifyIssueSet: fn },
  "design.evidence": { revision: fn, visual: fn, pixels: fn, axe: fn, tokens: fn },
  "design.publication": {
    reconcile: fn,
    readRevision: fn,
    approval: fn,
    observe: fn,
    publishIfCurrent: fn,
    invalidateApproval: fn,
  },
  "perf.bench": { plan: {}, provider: { verify: fn, claim: fn, measure: fn } },
  "meta.stages": { mining: fn, replay: fn },
  "meta.noLoosening": { read: fn, selected: fn },
};

/** The domain gate kinds, by the port their evaluator needs. */
export const DOMAIN_GATE_PORTS: Readonly<Record<string, string>> = {
  "builtin.devops_opa": "devops.savedPlan",
  "builtin.devops_checkov": "devops.savedPlan",
  "builtin.devops_infracost_budget": "devops.savedPlan",
  "builtin.devops_base_unchanged": "devops.savedPlan",
  "builtin.citations_resolve": "sre.citations",
  "builtin.runbook_dry_run": "sre.runbookDryRun",
  "builtin.sre_handoff_secret_scan": "sre.handoffScan",
  "builtin.pm_spec": "pm.specHash",
  "builtin.pm_issue_set": "pm.specHash",
  "builtin.design_visual_diff": "design.evidence",
  "builtin.design_axe": "design.evidence",
  "builtin.design_token_lint": "design.evidence",
  "builtin.differential_test": "perf.bench",
  "builtin.bench_compare": "perf.bench",
  "builtin.guard_metrics": "perf.bench",
  "builtin.ledger_mine": "meta.stages",
  "builtin.replay_eval": "meta.stages",
  "builtin.no_loosening": "meta.noLoosening",
};

/** The domain effectors, by the port they need. */
export const DOMAIN_EFFECTOR_PORTS: Readonly<Record<string, string>> = {
  "terraform.apply": "devops.apply",
  "runbook.exec": "sre.runbook",
  "pm.create_tracker_issues": "pm.tracker",
  "design.publish": "design.publication",
};

/** A port object that fails every call: enough to read an effector's shape, and no more. */
const inert = new Proxy(
  {},
  { get: () => () => Promise.reject(Error("no calls at compile")) },
) as never;

/** The domain effectors' names, approval needs and guarantees, for compile (no port is called). */
export const DOMAIN_EFFECTOR_SHAPES: readonly Pick<
  Effector,
  "name" | "requiresApproval" | "guarantee"
>[] = [
  createTerraformApplyEffector(inert),
  createRunbookEffector(inert),
  createPmTrackerEffector(inert, inert),
  createDesignPublicationEffector(inert),
].map(({ name, requiresApproval, guarantee }) => {
  if (guarantee === undefined) throw new Error(`${name} declares no delivery guarantee`);
  return { name, requiresApproval, guarantee };
});

/**
 * The domain effectors for the compile catalog: those `.factory/` names anywhere, and those
 * whose port is supplied complete (a pinned run may still name one). Without either, none, so
 * a factory without domain workflows or ports compiles against exactly the catalog it did.
 */
export function domainEffectorShapes(
  documents: readonly FactoryDocument[],
  ports?: DomainPorts | undefined,
) {
  const named = new Set<string>();
  // YAML aliases share objects and can refer to themselves: visit each object once.
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) value.forEach(visit);
    else
      for (const [key, item] of Object.entries(value)) {
        if (key === "effector" && typeof item === "string") named.add(item);
        else visit(item);
      }
  };
  for (const doc of documents) visit(doc.data);
  return DOMAIN_EFFECTOR_SHAPES.filter(
    (shape) =>
      named.has(shape.name) ||
      portProblem(ports, DOMAIN_EFFECTOR_PORTS[shape.name] as string) === undefined,
  );
}

/** One place a compiled workflow uses a domain gate or effector. */
export type DomainUse = {
  pack: Pack;
  port: string;
  /** `name@version`. */
  workflow: string;
  stage: string;
  /** `gate opa (builtin.devops_opa)` or `effector terraform.apply`. */
  what: string;
  /** A gate each fanout branch runs (not the merge's `integrate` gates). */
  fanout: boolean;
  /** A gate's enforcement, as the workflow declares it (`hard_mandatory` when it doesn't). */
  enforcement?: string;
  /** A gate of a gate stage that publishes outputs: they come only from passing gates. */
  outputs?: boolean;
  /**
   * An effect stage's precondition. The engine never evaluates these (`startEffect` doesn't read
   * them, and `passGatesOf` gives an effect stage no gates), with or without the port.
   */
  precondition?: boolean;
};

type Loose = Record<string, unknown>;
const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** Every domain gate and effector the compiled workflows' stages use, in stage order. */
export function domainUses(factory: CompiledFactory): DomainUse[] {
  const uses: DomainUse[] = [];
  for (const w of factory.workflows) {
    const workflow = `${w.pin.name}@${w.pin.version}`;
    const seen = new Set<string>();
    const add = (use: Omit<DomainUse, "pack" | "workflow">) => {
      const key = `${workflow}\0${use.stage}\0${use.what}`;
      if (seen.has(key)) return;
      seen.add(key);
      uses.push({ pack: use.port.split(".")[0] as Pack, workflow, ...use });
    };
    const visit = (stage: Loose, id: string, branch = false) => {
      const integrate = stage.integrate as Loose | undefined;
      // A fanout's own gates run in each branch; its `integrate` gates run once, on the merge.
      const gates = (refs: unknown, fanout: boolean, outputs = false, precondition = false) => {
        for (const ref of names(refs)) {
          const gate = w.gates[ref] as { kind?: string; enforcement?: string } | undefined;
          const port = gate?.kind === undefined ? undefined : DOMAIN_GATE_PORTS[gate.kind];
          if (port)
            add({
              port,
              stage: id,
              what: `gate ${ref} (${gate?.kind})`,
              fanout,
              enforcement: gate?.enforcement ?? "hard_mandatory",
              outputs,
              ...(precondition && { precondition }),
            });
        }
      };
      const publishes = stage.kind === "gate" && names(stage.outputs).length > 0;
      gates(stage.gates, branch || stage.kind === "fanout", publishes);
      gates(integrate?.gates, branch);
      gates(stage.preconditions, branch, false, stage.kind === "effect");
      if (stage.kind === "effect" && typeof stage.effector === "string") {
        const port = DOMAIN_EFFECTOR_PORTS[stage.effector];
        if (port) add({ port, stage: id, what: `effector ${stage.effector}`, fanout: branch });
      }
      // A loop's body, and a fanout's branch stage (which has the fanout's id).
      if (Array.isArray(stage.body))
        for (const inner of stage.body as Loose[]) visit(inner, String(inner.id), branch);
      if (stage.stage && typeof stage.stage === "object") visit(stage.stage as Loose, id, true);
    };
    for (const stage of w.definition.spec.stages as unknown as Loose[])
      visit(stage, String(stage.id));
  }
  return uses;
}

function portValue(ports: DomainPorts | undefined, port: string): unknown {
  const [pack, key] = port.split(".") as [Pack, string];
  return (ports?.[pack] as Loose | undefined)?.[key];
}

/**
 * Whether a port is usable, or why not: absent (""), the wrong type, or supplied without some
 * required members (undefined or null), named by path, such as `broker.withDispatch`.
 */
function portProblem(ports: DomainPorts | undefined, port: string): string | undefined {
  const value = portValue(ports, port);
  if (value === undefined) return "";
  const need = PORTS[port] ?? fn;
  const wrong = (v: unknown, n: Need) =>
    n === "function"
      ? typeof v !== "function" && "not a function"
      : typeof n === "object" && typeof v !== "object" && typeof v !== "function"
        ? "not an object"
        : false;
  const top =
    value === null ? (need === fn ? "not a function" : "not an object") : wrong(value, need);
  if (top) return top;
  const missing: string[] = [];
  const mistyped: string[] = [];
  const check = (v: unknown, n: Need, path: string) => {
    if (typeof n !== "object") return;
    for (const [member, inner] of Object.entries(n)) {
      const at = path ? `${path}.${member}` : member;
      const item = (v as Loose)[member];
      if (item === undefined || item === null) missing.push(at);
      else {
        const problem = wrong(item, inner);
        if (problem) mistyped.push(`${at} is ${problem}`);
        else check(item, inner, at);
      }
    }
  };
  check(value, need, "");
  const problems = [
    ...(missing.length ? [`supplied without ${missing.join(", ")}`] : []),
    ...mistyped,
  ];
  return problems.length ? problems.join("; ") : undefined;
}

/**
 * What a run does at a domain gate with no evaluator: the gate engine records `error`, and its
 * enforcement decides the rest (gates/enforce.ts, workflow/decide/gates.ts).
 */
export function gateConsequence(use: Pick<DomainUse, "fanout" | "enforcement" | "outputs">) {
  const mandatory = use.enforcement === "hard_mandatory" || use.enforcement === "soft_mandatory";
  if (mandatory) {
    const waive = use.enforcement === "soft_mandatory" ? " (a person can waive it)" : "";
    return use.fanout
      ? `that ${use.enforcement} gate errors in every branch, so no branch is a candidate and the run blocks with policy_denied`
      : `that ${use.enforcement} gate errors and the run blocks with gate_error${waive}`;
  }
  // advisory and shadow: the error is recorded and the pass is satisfied.
  return use.outputs
    ? `that ${use.enforcement} gate errors; it doesn't block the pass, but the stage publishes its outputs only from passing gates, so unless another gate reports them the run blocks with gate_error`
    : `that ${use.enforcement} gate errors; the error is recorded and the run goes on without its check`;
}

export type DomainPlan = {
  /** For `buildEvaluators`'s `domains`: absent when nothing is registered. */
  evaluators?: DomainEvaluatorsInput;
  /** The domain effectors, built from their ports. */
  effectors: Effector[];
  /** Gates without their ports, and unknown or incomplete ports. */
  warnings: string[];
  /** Effectors without their ports: why startup can't go on. */
  refusal?: string;
};

/**
 * What the domain packs need and what they register: every complete port, used or not.
 * `installed` reads the packs in `.factory/factory.lock`; it is read only when some workflow
 * uses a domain gate or effector.
 */
export async function planDomains(input: {
  factory: CompiledFactory;
  ports?: DomainPorts | undefined;
  installed: () => Promise<ReadonlySet<string>>;
}): Promise<DomainPlan> {
  const { ports } = input;
  const uses = domainUses(input.factory);
  const warnings: string[] = [];
  const refusals: string[] = [];
  // Every complete port is registered, used or not: a run pinned to an older workflow
  // version may still reach its gate or effect after a restart.
  const usable = new Set(Object.keys(PORTS).filter((p) => portProblem(ports, p) === undefined));
  const used = new Set<string>();
  const installed = uses.length ? await input.installed() : new Set<string>();
  for (const use of uses) {
    used.add(use.port);
    const problem = portProblem(ports, use.port);
    const where =
      `pack ${use.pack}${installed.has(use.pack) ? "" : " (not in .factory/factory.lock)"}: ` +
      `workflow ${use.workflow}, stage ${use.stage}: ${use.what}`;
    // An effect stage's precondition is never evaluated, so the port changes nothing: say so
    // either way, and don't promise that supplying it helps.
    if (use.precondition) {
      warnings.push(
        `${where} is an effect stage precondition, which the engine doesn't evaluate${
          problem === undefined
            ? ""
            : ` (it would need AgentsRuntime.domains.${use.port}${problem ? `, ${problem}` : ""})`
        }, with or without the port, so the effect runs without that check`,
      );
      continue;
    }
    if (problem === undefined) continue;
    const line = `${where} needs AgentsRuntime.domains.${use.port}${problem ? ` (${problem})` : ""}`;
    // A missing effector refuses startup (before #384 compile refused it); a missing gate
    // evaluator only warns (before #384 the workflow started and the gate errored in the run).
    if (use.enforcement === undefined) refusals.push(line);
    else warnings.push(`${line}; until it is supplied, ${gateConsequence(use)}`);
  }
  // An unknown port, or an incomplete one no workflow uses, is said, never silently dropped.
  for (const [pack, keys] of Object.entries(ports ?? {}))
    for (const [key, value] of Object.entries((keys ?? {}) as Loose)) {
      const port = `${pack}.${key}`;
      if (value === undefined || used.has(port)) continue;
      if (!(port in PORTS))
        warnings.push(
          `AgentsRuntime.domains.${port} isn't a domain port factory up knows: not registered`,
        );
      else {
        const problem = portProblem(ports, port);
        if (problem)
          warnings.push(`AgentsRuntime.domains.${port} is incomplete (${problem}): not registered`);
      }
    }

  const has = (port: string) => usable.has(port);
  // A usable port has passed `portProblem`, so it has the fields its factory reads.
  const get = (port: string) => portValue(ports, port) as never;
  const extra: GateEvaluator[] = [];
  const sre: NonNullable<DomainEvaluatorsInput["sre"]> = {};
  const evaluators: DomainEvaluatorsInput = {};
  if (has("devops.savedPlan")) extra.push(createDevOpsGateEvaluator(get("devops.savedPlan")));
  if (has("sre.citations")) sre.citations = get("sre.citations");
  if (has("sre.runbookDryRun")) sre.runbookDryRun = get("sre.runbookDryRun");
  if (has("sre.handoffScan")) sre.handoffScan = get("sre.handoffScan");
  if (has("pm.specHash")) extra.push(...createPmGateEvaluators(get("pm.specHash")));
  if (has("design.evidence")) extra.push(createDesignGateEvaluator(get("design.evidence")));
  if (has("perf.bench")) evaluators.perf = get("perf.bench");
  if (has("meta.stages")) extra.push(createMetaStageEvaluator(get("meta.stages")));
  if (has("meta.noLoosening")) {
    const { read, selected } = portValue(ports, "meta.noLoosening") as NonNullable<
      NonNullable<DomainPorts["meta"]>["noLoosening"]
    >;
    extra.push(createNoLooseningEvaluator(read, selected));
  }
  if (Object.keys(sre).length) evaluators.sre = sre;
  if (extra.length) evaluators.extra = extra;

  const effectors: Effector[] = [];
  if (has("devops.apply")) effectors.push(createTerraformApplyEffector(get("devops.apply")));
  if (has("sre.runbook")) effectors.push(createRunbookEffector(get("sre.runbook")));
  if (has("pm.tracker")) {
    const { broker, verifyIssueSet } = portValue(ports, "pm.tracker") as NonNullable<
      NonNullable<DomainPorts["pm"]>["tracker"]
    >;
    effectors.push(createPmTrackerEffector(broker, verifyIssueSet));
  }
  if (has("design.publication"))
    effectors.push(createDesignPublicationEffector(get("design.publication")));

  return {
    ...(Object.keys(evaluators).length ? { evaluators } : {}),
    effectors,
    warnings,
    ...(refusals.length
      ? {
          refusal: `the domain effectors these workflows use need ports factory up doesn't have:\n${refusals.map((r) => `  ${r}`).join("\n")}\nSupply them through AgentsRuntime.domains (a host embedding factory up), or remove those workflows from .factory/`,
        }
      : {}),
  };
}

/**
 * Adds the domain effectors to the list the engine and scheduler run, after `--forge` has put
 * its own in place of GitHub's, or `--local` its local ones. A domain effector uses only its
 * port, never a forge's API, so it runs the same in every mode. Then checks that every domain
 * effector a workflow names is there: one compile accepted is never dropped.
 */
export function addDomainEffectors(
  effectors: Effector[],
  domain: readonly Effector[],
  factory: CompiledFactory,
): void {
  for (const effector of domain) {
    if (effectors.some((e) => e.name === effector.name))
      throw new Error(`effector ${effector.name} is registered twice`);
    effectors.push(effector);
  }
  const missing = domainUses(factory).filter(
    (use) =>
      use.what.startsWith("effector ") && !effectors.some((e) => `effector ${e.name}` === use.what),
  );
  if (missing.length)
    throw new Error(
      `domain effectors compile accepted aren't registered:\n${missing.map((m) => `  workflow ${m.workflow}, stage ${m.stage}: ${m.what}`).join("\n")}`,
    );
}
