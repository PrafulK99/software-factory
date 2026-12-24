import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGitHubClient } from "@agentrail/github";
import { createAgentrailEvaluator } from "@agentrail/verifier";
import { buildEvaluators } from "@agentrail/verify";
import {
  type CompiledFactory,
  compileFactory,
  type Effector,
  memoryBlobStore,
  readFactoryDir,
  scriptedEffectors,
} from "@agentrail/workflow";
import { describe, expect, it, vi } from "vitest";
import { agentLoader } from "../src/agent-loader.ts";
import { runAsync } from "../src/main.ts";
import { loadAgentsConfig } from "../src/up-agents-config.ts";
import { EFFECTOR_SHAPES } from "../src/up-agents-effectors.ts";
import type { AgentsInput } from "../src/up-agents-types.ts";
import { parseUpArgs, type UpArgs } from "../src/up-args.ts";
import { wireCoordinatorCredentials } from "../src/up-context-prompt.ts";
import {
  addDomainEffectors,
  DOMAIN_EFFECTOR_PORTS,
  DOMAIN_EFFECTOR_SHAPES,
  DOMAIN_GATE_PORTS,
  type DomainPorts,
  domainEffectorShapes,
  domainUses,
  gateConsequence,
  planDomains,
} from "../src/up-domains.ts";
import { forgeEffectors, GITLAB_EFFECTOR_SHAPES } from "../src/up-forge.ts";
import { wireLocalEffectors } from "../src/up-local-agents.ts";
import { start } from "./phase4-e2e/stack.ts";
import { compile, install } from "./phase4-e2e/workspace.ts";

const root = new URL("../../../", import.meta.url);
const STRICT = ["devops.plan-apply", "sre.investigate", "pm.spec-to-issues", "design.update"];
const LENIENT = ["perf.optimize", "meta.improve"];
const GATE_ERR =
  "until it is supplied, that hard_mandatory gate errors and the run blocks with gate_error";

/** Every domain port, as fakes that are never called here. */
function allPorts(): DomainPorts {
  const fn = () => vi.fn();
  return {
    devops: {
      savedPlan: fn(),
      apply: {
        read: fn(),
        verifier: { locks: { providers: {}, modules: {} }, monthlyBudgetUsd: 1, run: fn() },
        current: fn(),
        broker: { lookup: fn(), submit: fn() },
        run: fn(),
      },
    },
    sre: {
      citations: { incident: fn(), call: fn() },
      runbookDryRun: fn(),
      handoffScan: {
        schemaDigest: `sha256:${"0".repeat(64)}`,
        scanner: { open: fn(), record: fn() },
      },
      runbook: { withSubmission: fn() },
    },
    pm: { specHash: fn(), tracker: { broker: { withDispatch: fn() }, verifyIssueSet: fn() } },
    design: {
      evidence: { revision: fn(), visual: fn(), pixels: fn(), axe: fn(), tokens: fn() },
      publication: {
        reconcile: fn(),
        readRevision: fn(),
        approval: fn(),
        observe: fn(),
        publishIfCurrent: fn(),
        invalidateApproval: fn(),
      },
    },
    perf: { bench: { plan: {} as never, provider: { verify: fn(), claim: fn(), measure: fn() } } },
    meta: { stages: { mining: fn(), replay: fn() }, noLoosening: { read: fn(), selected: fn() } },
  };
}

const only = (factory: CompiledFactory, names: readonly string[]): CompiledFactory => ({
  ...factory,
  workflows: factory.workflows.filter((w) => names.includes(w.pin.name)),
});
const ref = (factory: CompiledFactory, name: string) =>
  `${name}@${factory.workflows.find((w) => w.pin.name === name)?.pin.version}`;
const allInstalled = async () => new Set(["devops", "sre", "pm", "design", "perf", "meta"]);
const github = createGitHubClient({
  baseUrl: "https://github.invalid",
  tokenProvider: { readOnly: true, getToken: async () => ({ ok: true, value: "" }) },
});

async function withInstalled(work: (factory: CompiledFactory) => Promise<void>) {
  const workspace = await install();
  try {
    await work(workspace.factory);
  } finally {
    await workspace.close();
  }
}

describe("a factory without domain workflows", () => {
  it("registers nothing, reads no lock and names the same effectors", async () => {
    const docs = readFactoryDir(fileURLToPath(new URL(".factory", root)));
    if (!docs.ok) throw Error(JSON.stringify(docs.error));
    expect(domainEffectorShapes(docs.value)).toEqual([]);
    const compiled = await compileFactory(docs.value, {
      loadAgent: agentLoader(fileURLToPath(new URL(".factory", root))),
    });
    if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
    expect(domainUses(compiled.value)).toEqual([]);
    const installed = vi.fn(allInstalled);
    const plan = await planDomains({ factory: compiled.value, installed });
    expect(plan).toEqual({ effectors: [], warnings: [] });
    expect(installed).not.toHaveBeenCalled();
  });
});

describe("domain gates and effectors the workflows use", () => {
  it("finds them in stages, loop bodies, fanout branches and effect preconditions", async () => {
    await withInstalled(async (factory) => {
      const uses = domainUses(factory);
      const at = (name: string, stage: string) =>
        uses
          .filter((u) => u.workflow === ref(factory, name) && u.stage === stage)
          .map((u) => u.what);
      expect(at("devops.plan-apply", "plan")).toEqual([
        "gate opa (builtin.devops_opa)",
        "gate checkov (builtin.devops_checkov)",
        "gate infracost_budget (builtin.devops_infracost_budget)",
      ]);
      expect(at("devops.plan-apply", "apply")).toEqual([
        "gate base_unchanged_since_plan (builtin.devops_base_unchanged)",
        "effector terraform.apply",
      ]);
      // perf's fanout is inside a loop: its branch gates carry the fanout's id.
      expect(at("perf.optimize", "generate")).toContain(
        "gate differential_test (builtin.differential_test)",
      );
      expect(at("meta.improve", "mine")).toEqual(["gate mine_ledger (builtin.ledger_mine)"]);
      expect(at("sre.investigate", "act")).toEqual(["effector runbook.exec"]);
    });
  }, 30_000);

  it("puts in the compile catalog the domain effectors .factory/ names or a complete port serves", async () => {
    const docs = [
      {
        file: "a.yaml",
        data: { spec: { stages: [{ kind: "effect", effector: "runbook.exec" }] } },
      },
    ];
    expect(domainEffectorShapes(docs as never).map((s) => s.name)).toEqual(["runbook.exec"]);
    // A complete port adds its effector unnamed; an incomplete one doesn't.
    const ports: DomainPorts = {
      design: allPorts().design ?? {},
      pm: { tracker: { broker: { withDispatch: vi.fn() } } as never },
    };
    expect(domainEffectorShapes(docs as never, ports).map((s) => s.name)).toEqual([
      "runbook.exec",
      "design.publish",
    ]);
    expect(domainEffectorShapes([], {}).map((s) => s.name)).toEqual([]);
  });

  it("reads self-referencing YAML without overflowing the stack", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-domains-cycle-"));
    try {
      // `self: *stage` makes the parsed stage contain itself.
      await writeFile(
        join(dir, "w.yaml"),
        "kind: Workflow\nspec:\n  stages:\n    - &stage\n      kind: effect\n      effector: runbook.exec\n      self: *stage\n",
      );
      const docs = readFactoryDir(dir);
      if (!docs.ok) throw Error(JSON.stringify(docs.error));
      const data = docs.value[0]?.data as { spec: { stages: Record<string, unknown>[] } };
      const stage = data.spec.stages[0];
      expect(stage?.self).toBe(stage);
      expect(domainEffectorShapes(docs.value).map((s) => s.name)).toEqual(["runbook.exec"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a port's required members", () => {
  const none = { workflows: [] } as unknown as CompiledFactory;
  const plan = (ports: unknown) =>
    planDomains({ factory: none, ports: ports as DomainPorts, installed: allInstalled });

  it("count a null, mistyped or missing nested member as incomplete, naming its path", async () => {
    const ports = {
      devops: {
        apply: {
          read: vi.fn(),
          verifier: { locks: {}, monthlyBudgetUsd: 1 },
          current: vi.fn(),
          broker: null,
          run: vi.fn(),
        },
      },
      sre: {
        runbook: { withSubmission: "yes" },
        handoffScan: { schemaDigest: "sha256:x", scanner: { open: vi.fn(), record: 1 } },
      },
      pm: { tracker: { broker: {}, verifyIssueSet: null } },
      perf: { bench: { plan: {}, provider: { verify: vi.fn() } } },
      meta: { stages: null },
    };
    const result = await plan(ports);
    expect(result.warnings).toEqual([
      "AgentsRuntime.domains.devops.apply is incomplete (supplied without verifier.locks.providers, verifier.locks.modules, verifier.run, broker): not registered",
      "AgentsRuntime.domains.sre.runbook is incomplete (withSubmission is not a function): not registered",
      "AgentsRuntime.domains.sre.handoffScan is incomplete (scanner.record is not a function): not registered",
      "AgentsRuntime.domains.pm.tracker is incomplete (supplied without broker.withDispatch, verifyIssueSet): not registered",
      "AgentsRuntime.domains.perf.bench is incomplete (supplied without provider.claim, provider.measure): not registered",
      "AgentsRuntime.domains.meta.stages is incomplete (not an object): not registered",
    ]);
    expect(result.effectors).toEqual([]);
    expect(result.evaluators).toBeUndefined();
    expect(domainEffectorShapes([], ports as unknown as DomainPorts)).toEqual([]);
  });

  it("accept complete adapters, class instances with prototype methods included", async () => {
    class Runbook {
      withSubmission() {
        return Promise.reject(Error("not called"));
      }
    }
    class Tracker {
      withDispatch() {
        return Promise.reject(Error("not called"));
      }
    }
    class Scanner {
      open() {
        return Promise.reject(Error("not called"));
      }
      record() {
        return Promise.reject(Error("not called"));
      }
    }
    class Bench {
      verify() {
        return Promise.resolve(false);
      }
      claim() {
        return Promise.resolve(false);
      }
      measure() {
        return Promise.resolve([]);
      }
    }
    class Publication {
      reconcile() {}
      readRevision() {}
      approval() {}
      observe() {}
      publishIfCurrent() {}
      invalidateApproval() {}
    }
    const ports = {
      sre: {
        runbook: new Runbook(),
        handoffScan: { schemaDigest: "sha256:x", scanner: new Scanner() },
      },
      pm: { tracker: { broker: new Tracker(), verifyIssueSet: vi.fn() } },
      perf: { bench: { plan: {}, provider: new Bench() } },
      design: { publication: new Publication() },
    };
    const result = await plan(ports);
    expect(result.warnings).toEqual([]);
    expect(result.effectors.map((e) => e.name)).toEqual([
      "runbook.exec",
      "pm.create_tracker_issues",
      "design.publish",
    ]);
    expect(result.evaluators?.perf).toBeDefined();
    expect(result.evaluators?.sre?.handoffScan).toBeDefined();
    expect(domainEffectorShapes([], ports as unknown as DomainPorts).map((s) => s.name)).toEqual([
      "runbook.exec",
      "pm.create_tracker_issues",
      "design.publish",
    ]);
    // And every fake in allPorts() is complete.
    expect((await plan(allPorts())).warnings).toEqual([]);
  });
});

describe("devops, sre, pm and design without their ports", () => {
  it("refuse to start for their effectors, naming the pack, workflow, stage and port", async () => {
    await withInstalled(async (factory) => {
      const strict = only(factory, STRICT);
      const plan = await planDomains({ factory: strict, installed: allInstalled });
      const devops = ref(factory, "devops.plan-apply");
      // A missing gate port only warns, whatever the pack; the effectors refuse.
      expect(plan.warnings).toContain(
        `pack devops: workflow ${devops}, stage plan: gate opa (builtin.devops_opa) needs AgentsRuntime.domains.devops.savedPlan; ${GATE_ERR}`,
      );
      expect(plan.refusal).not.toContain("gate ");
      expect(plan.refusal).toContain(
        `pack devops: workflow ${devops}, stage apply: effector terraform.apply needs AgentsRuntime.domains.devops.apply`,
      );
      expect(plan.refusal).toContain(
        `pack sre: workflow ${ref(factory, "sre.investigate")}, stage act: effector runbook.exec needs AgentsRuntime.domains.sre.runbook`,
      );
      expect(plan.refusal).toContain(
        `pack pm: workflow ${ref(factory, "pm.spec-to-issues")}, stage publish: effector pm.create_tracker_issues needs AgentsRuntime.domains.pm.tracker`,
      );
      expect(plan.refusal).toContain(
        `pack design: workflow ${ref(factory, "design.update")}, stage publish: effector design.publish needs AgentsRuntime.domains.design.publication`,
      );
      expect(plan.effectors).toEqual([]);
      expect(plan.evaluators).toBeUndefined();
    });
  }, 30_000);

  it("names a workflow that isn't in factory.lock", async () => {
    await withInstalled(async (factory) => {
      const plan = await planDomains({
        factory: only(factory, ["sre.investigate"]),
        installed: async () => new Set(),
      });
      expect(plan.refusal).toContain("pack sre (not in .factory/factory.lock): workflow");
    });
  }, 30_000);

  it("refuse an incomplete effector port and warn about an incomplete gate port, saying which", async () => {
    await withInstalled(async (factory) => {
      const ports = allPorts();
      ports.pm = { ...ports.pm, tracker: { broker: { withDispatch: vi.fn() } } as never };
      ports.devops = { ...ports.devops, savedPlan: {} as never };
      const plan = await planDomains({
        factory: only(factory, STRICT),
        ports,
        installed: allInstalled,
      });
      expect(plan.refusal).toContain(
        "needs AgentsRuntime.domains.pm.tracker (supplied without verifyIssueSet)",
      );
      expect(
        plan.warnings.some((w) =>
          w.includes("needs AgentsRuntime.domains.devops.savedPlan (not a function)"),
        ),
      ).toBe(true);
      expect(plan.refusal).not.toContain("savedPlan");
      // The ports that are complete are still built; startup stops on the refusal.
      expect(plan.refusal).not.toContain("sre.");
    });
  }, 30_000);
});

describe("perf and meta without their evaluators", () => {
  it("warn with the same detail, and refuse nothing", async () => {
    await withInstalled(async (factory) => {
      const plan = await planDomains({ factory: only(factory, LENIENT), installed: allInstalled });
      expect(plan.refusal).toBeUndefined();
      expect(plan.warnings).toContain(
        `pack meta: workflow ${ref(factory, "meta.improve")}, stage mine: gate mine_ledger (builtin.ledger_mine) needs AgentsRuntime.domains.meta.stages; ${GATE_ERR}`,
      );
      expect(
        plan.warnings.some((w) => w.includes("needs AgentsRuntime.domains.meta.noLoosening")),
      ).toBe(true);
      const perf = `pack perf: workflow ${ref(factory, "perf.optimize")}`;
      // A gate stage blocks with gate_error; a fanout branch gate disqualifies every branch.
      expect(plan.warnings).toContain(
        `${perf}, stage confirm: gate bench_compare (builtin.bench_compare) needs AgentsRuntime.domains.perf.bench; ${GATE_ERR}`,
      );
      expect(plan.warnings).toContain(
        `${perf}, stage generate: gate differential_test (builtin.differential_test) needs AgentsRuntime.domains.perf.bench; until it is supplied, that hard_mandatory gate errors in every branch, so no branch is a candidate and the run blocks with policy_denied`,
      );
    });
  }, 30_000);

  it("report a partly supplied port and register the complete ones", async () => {
    await withInstalled(async (factory) => {
      const ports: DomainPorts = {
        perf: { bench: { plan: {} as never } as never },
        meta: { stages: { mining: vi.fn(), replay: vi.fn() } },
      };
      const plan = await planDomains({
        factory: only(factory, LENIENT),
        ports,
        installed: allInstalled,
      });
      expect(plan.refusal).toBeUndefined();
      expect(plan.warnings.some((w) => w.includes("perf.bench (supplied without provider)"))).toBe(
        true,
      );
      expect(plan.warnings.some((w) => w.includes("meta.stages"))).toBe(false);
      expect(plan.evaluators?.extra?.flatMap((e) => e.kinds)).toEqual([
        "builtin.ledger_mine",
        "builtin.replay_eval",
      ]);
      expect(plan.evaluators?.perf).toBeUndefined();
    });
  }, 30_000);
});

/** A devops gate with no effector: a gate-only workflow from a strict pack. */
const policyCheck = (enforcement: string, publish: boolean) => `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.policy-check, version: 1 }
spec:
  artifacts:
    plan: { type: acme/plan }
    verdict: { type: acme/verdict }
  stages:
    - { id: draft, kind: agent, agent: perf-frame, outputs: [plan]${publish ? "" : ", gates: [opa]"} }
${publish ? "    - { id: check, kind: gate, gates: [opa], outputs: [verdict] }\n" : ""}  gates:
    opa: { kind: builtin.devops_opa, enforcement: ${enforcement} }
`;

describe("a domain gate without its port", () => {
  it("says what its enforcement makes the run do", () => {
    const at = (enforcement: string, more: { fanout?: boolean; outputs?: boolean } = {}) =>
      gateConsequence({ enforcement, fanout: false, ...more });
    expect(at("hard_mandatory")).toBe(
      "that hard_mandatory gate errors and the run blocks with gate_error",
    );
    expect(at("soft_mandatory")).toBe(
      "that soft_mandatory gate errors and the run blocks with gate_error (a person can waive it)",
    );
    expect(at("hard_mandatory", { fanout: true })).toBe(
      "that hard_mandatory gate errors in every branch, so no branch is a candidate and the run blocks with policy_denied",
    );
    for (const e of ["advisory", "shadow"]) {
      expect(at(e)).toBe(
        `that ${e} gate errors; the error is recorded and the run goes on without its check`,
      );
      expect(at(e, { outputs: true })).toBe(
        `that ${e} gate errors; it doesn't block the pass, but the stage publishes its outputs only from passing gates, so unless another gate reports them the run blocks with gate_error`,
      );
    }
  });

  it("is warned about as the run then behaves, for each enforcement", async () => {
    const cases = [
      ["hard_mandatory", false, "blocked gate_error"],
      ["soft_mandatory", false, "blocked gate_error"],
      ["advisory", false, "succeeded"],
      ["shadow", false, "succeeded"],
      // A gate stage with no input, like meta's mine, publishes its outputs only from passing gates.
      ["advisory", true, "blocked gate_error"],
    ] as const;
    for (const [enforcement, publish, expected] of cases) {
      const ws = await install();
      try {
        await writeFile(
          join(ws.dir, "workflows", "acme.policy-check.yaml"),
          policyCheck(enforcement, publish),
        );
        const docs = readFactoryDir(ws.dir);
        if (!docs.ok) throw Error(JSON.stringify(docs.error));
        const compiled = await compile(ws.dir, docs.value);
        if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
        const plan = await planDomains({
          factory: only(compiled.value, ["acme.policy-check"]),
          installed: allInstalled,
        });
        expect(plan.refusal).toBeUndefined();
        expect(plan.warnings).toHaveLength(1);
        const warned = plan.warnings[0]?.includes("the run blocks with gate_error")
          ? "blocked gate_error"
          : plan.warnings[0]?.endsWith("the run goes on without its check")
            ? "succeeded"
            : plan.warnings[0];
        const stack = await start({
          ...ws,
          factory: compiled.value,
          blobs: memoryBlobStore(),
          clock: { now: Date.UTC(2026, 11, 1) },
          output: () => ({ ok: true }),
          domains: {},
          effectors: scriptedEffectors({}),
        });
        try {
          const id = await stack.submit("acme.policy-check");
          await stack.scheduler.drain();
          const run = await stack.engine.view(id);
          const reason = (run?.current as { reason?: string } | undefined)?.reason;
          const outcome = run?.status === "blocked" ? `blocked ${reason}` : run?.status;
          expect({ enforcement, publish, outcome, warned }).toEqual({
            enforcement,
            publish,
            outcome: expected,
            warned: expected,
          });
        } finally {
          await stack.close();
        }
      } finally {
        await ws.close();
      }
    }
  }, 120_000);
});

/** devops' apply stage precondition, with the port supplied: the engine never evaluates it. */
const PRECONDITION = (workflow: string, port = "") =>
  `pack devops: workflow ${workflow}, stage apply: gate base_unchanged_since_plan (builtin.devops_base_unchanged) is an effect stage precondition, which the engine doesn't evaluate${port}, with or without the port, so the effect runs without that check`;

describe("an effect stage precondition", () => {
  it("is marked, and warned about as unevaluated with or without its port", async () => {
    await withInstalled(async (factory) => {
      const devops = only(factory, ["devops.plan-apply"]);
      const workflow = ref(factory, "devops.plan-apply");
      const preconditions = domainUses(devops).filter((u) => u.precondition);
      expect(preconditions.map((u) => [u.stage, u.what])).toEqual([
        ["apply", "gate base_unchanged_since_plan (builtin.devops_base_unchanged)"],
      ]);
      // The stage's own gates aren't preconditions.
      expect(domainUses(devops).find((u) => u.what.startsWith("gate opa"))?.precondition).toBe(
        undefined,
      );

      const without = await planDomains({ factory: devops, installed: allInstalled });
      const line = PRECONDITION(
        workflow,
        " (it would need AgentsRuntime.domains.devops.savedPlan)",
      );
      expect(without.warnings).toContain(line);
      expect(without.warnings.filter((w) => w.includes("base_unchanged"))).toEqual([line]);
      expect(
        without.warnings.some(
          (w) => w.includes("base_unchanged") && w.includes("until it is supplied"),
        ),
      ).toBe(false);
      // The effector still refuses; the precondition never does.
      expect(without.refusal).toContain("effector terraform.apply");
      expect(without.refusal).not.toContain("base_unchanged");

      const incomplete = await planDomains({
        factory: devops,
        ports: { devops: { ...devopsPorts().devops, savedPlan: {} as never } },
        installed: allInstalled,
      });
      expect(incomplete.warnings).toContain(
        PRECONDITION(
          workflow,
          " (it would need AgentsRuntime.domains.devops.savedPlan, not a function)",
        ),
      );

      const supplied = await planDomains({
        factory: devops,
        ports: devopsPorts(),
        installed: allInstalled,
      });
      expect(supplied.refusal).toBeUndefined();
      expect(supplied.warnings).toEqual([PRECONDITION(workflow)]);
    });
  }, 30_000);
});

describe("with every port supplied", () => {
  it("registers each used gate kind and effector once, warning only about the precondition", async () => {
    await withInstalled(async (factory) => {
      const plan = await planDomains({ factory, ports: allPorts(), installed: allInstalled });
      expect(plan.refusal).toBeUndefined();
      expect(plan.warnings).toEqual([PRECONDITION(ref(factory, "devops.plan-apply"))]);
      expect(plan.effectors.map((e) => e.name).sort()).toEqual(
        Object.keys(DOMAIN_EFFECTOR_PORTS).sort(),
      );
      // The compile shapes are the real effectors' names, approvals and guarantees.
      expect(
        plan.effectors.map(({ name, requiresApproval, guarantee }) => ({
          name,
          requiresApproval,
          guarantee,
        })),
      ).toEqual(
        expect.arrayContaining(DOMAIN_EFFECTOR_SHAPES.map((s) => expect.objectContaining(s))),
      );
      // Every domain kind has an evaluator, and no kind is claimed twice (the gate engine throws).
      const base = buildEvaluators({ github }).flatMap((e) => e.kinds);
      const all = [
        ...buildEvaluators({ github, ...(plan.evaluators && { domains: plan.evaluators }) }),
        createAgentrailEvaluator({ apiKey: undefined }, "pass"),
      ].flatMap((e) => e.kinds);
      expect(new Set(all).size).toBe(all.length);
      expect(
        all
          .filter((k) => !base.includes(k) && k.startsWith("builtin.") && k in DOMAIN_GATE_PORTS)
          .sort(),
      ).toEqual(Object.keys(DOMAIN_GATE_PORTS).sort());
    });
  }, 30_000);

  it("registers complete ports no workflow uses, and reports unknown and incomplete ones", async () => {
    await withInstalled(async (factory) => {
      const all = allPorts();
      const ports = {
        ...all,
        sre: { ...all.sre, handoffScan: { schemaDigest: "sha256:x" } },
        extra: { thing: () => undefined },
      } as unknown as DomainPorts;
      const plan = await planDomains({
        factory: only(factory, ["meta.improve"]),
        ports,
        installed: allInstalled,
      });
      // A run pinned to an older workflow version may still reach these after a restart.
      expect(plan.effectors.map((e) => e.name).sort()).toEqual(
        Object.keys(DOMAIN_EFFECTOR_PORTS).sort(),
      );
      expect(plan.evaluators?.perf).toBeDefined();
      expect(plan.evaluators?.sre?.citations).toBeDefined();
      expect(plan.evaluators?.sre?.handoffScan).toBeUndefined();
      expect(plan.warnings).toEqual([
        "AgentsRuntime.domains.sre.handoffScan is incomplete (supplied without scanner): not registered",
        "AgentsRuntime.domains.extra.thing isn't a domain port factory up knows: not registered",
      ]);
    });
  }, 30_000);
});

describe("the effectors every mode runs", () => {
  const runbook: Effector = {
    ...(DOMAIN_EFFECTOR_SHAPES.find((s) => s.name === "runbook.exec") as Effector),
    apply: async () => ({ ok: true, result: {} }),
  };

  it("keeps a domain effector after --forge replaces GitHub's, and with --local's", async () => {
    await withInstalled(async (factory) => {
      const sre = only(factory, ["sre.investigate"]);
      const forge = forgeEffectors({
        kind: "gitlab",
        origin: "https://gitlab.invalid",
        host: "gitlab.invalid",
        binding: {
          origin: "https://gitlab.invalid",
          repoId: "1",
          repo: "acme/tools",
          sourceId: "gitlab",
          tenantId: "local",
          teamId: "local",
          projectId: "local",
        },
        identity: { kind: "gitlab", origin: "https://gitlab.invalid", userId: "1", login: "bot" },
        bot: {
          login: "bot",
          principal: { kind: "bot", id: "bot" },
          git: { name: "b", email: "b" },
        },
        token: "test-token-gitlab",
        fetch: () => Promise.reject(Error("no requests")),
      });
      addDomainEffectors(forge, [runbook], sre);
      expect(forge.map((e) => e.name)).toEqual([
        ...GITLAB_EFFECTOR_SHAPES.map((s) => s.name),
        "runbook.exec",
      ]);
      const local = wireLocalEffectors({} as never).effectors;
      addDomainEffectors(local, [runbook], sre);
      expect(local.map((e) => e.name)).toContain("runbook.exec");
    });
  }, 30_000);

  it("refuses when a used domain effector isn't there, or is there twice", async () => {
    await withInstalled(async (factory) => {
      const sre = only(factory, ["sre.investigate"]);
      expect(() => addDomainEffectors([], [], sre)).toThrow(
        `domain effectors compile accepted aren't registered:\n  workflow ${ref(factory, "sre.investigate")}, stage act: effector runbook.exec`,
      );
      expect(() => addDomainEffectors([runbook], [runbook], sre)).toThrow(
        "effector runbook.exec is registered twice",
      );
    });
  }, 30_000);
});

// --- loadAgentsConfig: the catalog, the refusal and the wiring in --forge and --local ---

const ORIGIN = "https://gitlab.example";
const fakeGitLab = (async (url: URL) => {
  const routes: Record<string, unknown> = {
    user: { id: 7, username: "factory-bot" },
    "projects/acme%2Ftools": { id: 42, path_with_namespace: "acme/tools", default_branch: "main" },
  };
  const body = routes[url.pathname.replace(/^\/api\/v4\//, "")];
  return body === undefined
    ? new Response("{}", { status: 404 })
    : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}) as NonNullable<AgentsInput["rt"]["forgeFetch"]>;

/**
 * A forge factory's own `dev.issue-to-pr@1`, in place of the built-in one, whose GitHub
 * effectors a forge can't run (as a `--forge` user's .factory/ does).
 */
const FORGE_DEV = {
  apiVersion: "factory/v1beta1",
  kind: "WorkflowTemplate",
  metadata: { name: "dev.issue-to-pr", version: 1 },
  spec: {
    artifacts: { change: { type: "git/change" } },
    stages: [
      { id: "implement", kind: "agent", agent: "implement", outputs: ["change"] },
      { id: "publish", kind: "effect", effector: "gitlab.open_merge_request", input: "change" },
    ],
  },
};

/** A repository with factory.yaml, a runner and the given packs installed. */
async function workspace(packs: readonly string[], forge = false) {
  const repo = await mkdtemp(join(tmpdir(), "sf-domains-"));
  const dir = join(repo, ".factory");
  await mkdir(join(dir, "runners"), { recursive: true });
  await copyFile(new URL("examples/runners/default.yaml", root), join(dir, "runners/default.yaml"));
  await writeFile(
    join(dir, "factory.yaml"),
    JSON.stringify({
      apiVersion: "factory/v1beta1",
      kind: "Factory",
      metadata: { name: "fixture" },
      spec: {
        pools: {
          local: { providers: [{ type: "local", isolation: "direct" }], max_concurrent_runs: 2 },
        },
        routing: [{ default: "local" }],
        defaults: { runner: "default", harness: "claude-code" },
      },
    }),
  );
  if (forge) {
    await mkdir(join(dir, "workflows"), { recursive: true });
    await writeFile(join(dir, "workflows/dev.issue-to-pr.yaml"), JSON.stringify(FORGE_DEV));
  }
  for (const pack of packs) {
    const added = await runAsync(["pack", "add", fileURLToPath(new URL(`packs/${pack}`, root))], {
      cwd: repo,
    });
    if (added.code !== 0) throw Error(added.stderr);
  }
  return { repo, close: () => rm(repo, { recursive: true, force: true }) };
}

async function load(repo: string, argv: string[], domains?: DomainPorts) {
  const parsed = parseUpArgs(["--agents", "--dev-unsafe-local-sandbox", ...argv]);
  if (parsed === "help" || !parsed.ok) throw Error("bad test arguments");
  const env = { GITLAB_TOKEN: "test-token-gitlab" };
  const warnings: string[] = [];
  const warn = (m: string) => void warnings.push(m);
  const stateDir = join(repo, "state");
  await mkdir(stateDir, { recursive: true });
  const input: AgentsInput = {
    args: parsed.args as UpArgs,
    root: repo,
    cwd: repo,
    stateDir,
    store: {
      transaction: async (work: (tx: unknown) => unknown) => work({ historyPage: async () => [] }),
    } as never,
    source: {} as never,
    owner: { kind: "user", id: "owner" },
    version: "0.0.0",
    rt: { env, forgeFetch: fakeGitLab, ...(domains && { domains }) },
    warn,
  };
  const config = await loadAgentsConfig(
    input,
    env,
    Date.now,
    wireCoordinatorCredentials(env, Date.now, warn),
  );
  return { config, warnings };
}

const devopsPorts = (): DomainPorts => ({ devops: allPorts().devops ?? {} });
const MODES = [
  {
    mode: "--forge gitlab",
    argv: ["--forge", "gitlab", "--forge-url", ORIGIN, "--repo", "acme/tools"],
    base: GITLAB_EFFECTOR_SHAPES,
  },
  { mode: "--local", argv: ["--local"], base: EFFECTOR_SHAPES },
] as const;

describe("factory up --agents with an installed domain pack", () => {
  for (const { mode, argv, base } of MODES) {
    it(`refuses devops without its ports, with ${mode}`, async () => {
      const ws = await workspace(["devops"], mode !== "--local");
      try {
        await expect(load(ws.repo, [...argv])).rejects.toThrow(
          /pack devops: workflow devops\.plan-apply@\d+, stage apply: effector terraform\.apply needs AgentsRuntime\.domains\.devops\.apply/,
        );
      } finally {
        await ws.close();
      }
    }, 30_000);

    it(`compiles and wires devops with its ports, with ${mode}`, async () => {
      const ws = await workspace(["devops"], mode !== "--local");
      try {
        const { config } = await load(ws.repo, [...argv], devopsPorts());
        expect(config.effectorNames).toEqual([...base.map((s) => s.name), "terraform.apply"]);
        expect(config.domains.effectors.map((e) => e.name)).toEqual(["terraform.apply"]);
        expect(config.domains.evaluators?.extra?.[0]?.kinds).toContain("builtin.devops_opa");
      } finally {
        await ws.close();
      }
    }, 30_000);
  }

  it("warns about meta without its evaluators, refuses nothing, and still loads dev.issue-to-pr", async () => {
    const ws = await workspace(["meta"]);
    try {
      const { config, warnings } = await load(ws.repo, ["--local"]);
      expect(config.domains.refusal).toBeUndefined();
      const meta = `workflow meta.improve@${config.factory.get("meta.improve")?.pin.version}`;
      expect(warnings).toContain(
        `pack meta: ${meta}, stage mine: gate mine_ledger (builtin.ledger_mine) needs AgentsRuntime.domains.meta.stages; ${GATE_ERR}`,
      );
      expect(warnings.some((w) => w.includes("needs AgentsRuntime.domains.meta.noLoosening"))).toBe(
        true,
      );
      // The other workflow compiled and loaded alongside it, with today's effector catalog.
      expect(config.factory.workflows.map((w) => w.pin.name).sort()).toEqual([
        "dev.issue-to-pr",
        "meta.improve",
      ]);
      expect(config.factory.get("dev.issue-to-pr")?.definition.spec.stages.length).toBeGreaterThan(
        0,
      );
      expect(config.effectorNames).toEqual(EFFECTOR_SHAPES.map((s) => s.name));
      expect(config.domains.effectors).toEqual([]);
      expect(config.domains.evaluators).toBeUndefined();
    } finally {
      await ws.close();
    }
  }, 30_000);

  it("starts a gate-only workflow from a strict pack with a warning per gate, whatever its enforcement", async () => {
    const ws = await workspace([]);
    try {
      await mkdir(join(ws.repo, ".factory/workflows"), { recursive: true });
      await writeFile(
        join(ws.repo, ".factory/workflows/acme.policy-check.yaml"),
        `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.policy-check, version: 1 }
spec:
  artifacts:
    change: { type: git/change }
  stages:
    - { id: implement, kind: agent, agent: implement, outputs: [change], gates: [opa, base, checkov, cost] }
  gates:
    opa: { kind: builtin.devops_opa, enforcement: hard_mandatory }
    base: { kind: builtin.devops_base_unchanged, enforcement: soft_mandatory }
    checkov: { kind: builtin.devops_checkov, enforcement: advisory }
    cost: { kind: builtin.devops_infracost_budget, enforcement: shadow }
`,
      );
      const { config, warnings } = await load(ws.repo, ["--local"]);
      expect(config.domains.refusal).toBeUndefined();
      expect(config.factory.get("acme.policy-check")).toBeDefined();
      const at =
        "pack devops (not in .factory/factory.lock): workflow acme.policy-check@1, stage implement";
      const needs = "needs AgentsRuntime.domains.devops.savedPlan; until it is supplied, that";
      expect(warnings.filter((w) => w.startsWith("pack "))).toEqual([
        `${at}: gate opa (builtin.devops_opa) ${needs} hard_mandatory gate errors and the run blocks with gate_error`,
        `${at}: gate base (builtin.devops_base_unchanged) ${needs} soft_mandatory gate errors and the run blocks with gate_error (a person can waive it)`,
        `${at}: gate checkov (builtin.devops_checkov) ${needs} advisory gate errors; the error is recorded and the run goes on without its check`,
        `${at}: gate cost (builtin.devops_infracost_budget) ${needs} shadow gate errors; the error is recorded and the run goes on without its check`,
      ]);
      expect(config.effectorNames).toEqual(EFFECTOR_SHAPES.map((s) => s.name));
    } finally {
      await ws.close();
    }
  }, 30_000);

  it("registers a complete port no workflow uses, and puts its effector in effectorNames", async () => {
    const ws = await workspace([]);
    try {
      const runbook = { withSubmission: vi.fn() };
      const { config, warnings } = await load(ws.repo, ["--local"], { sre: { runbook } });
      expect(config.effectorNames).toEqual([...EFFECTOR_SHAPES.map((s) => s.name), "runbook.exec"]);
      expect(config.domains.effectors.map((e) => e.name)).toEqual(["runbook.exec"]);
      expect(warnings.filter((w) => w.includes("AgentsRuntime.domains"))).toEqual([]);
    } finally {
      await ws.close();
    }
  }, 30_000);

  it("keeps today's catalog and registers nothing without domain workflows", async () => {
    const ws = await workspace([]);
    try {
      const { config, warnings } = await load(ws.repo, ["--local"]);
      expect(config.effectorNames).toEqual(EFFECTOR_SHAPES.map((s) => s.name));
      expect(config.domains).toEqual({ effectors: [], warnings: [] });
      expect(warnings.some((w) => w.includes("domains") || w.includes("pack "))).toBe(false);
    } finally {
      await ws.close();
    }
  }, 30_000);
});
