/**
 * A coordinator's dispatcher with fake access (a git proxy, factory-net's data plane, model tokens,
 * the broker), and workers calling its `WorkerService` in-process with the grant a remote worker
 * behind the relay holds. The dispatcher's timers (renewals, handover deadlines, its bounded
 * waits) fire only when a test fires them, and its monotonic clock moves only when a test moves
 * it. A restart is a new engine and dispatcher on the same store and the same fakes: factory-net
 * and its sessions outlive the coordinator's process.
 */
import type { FactoryEvent, NodeId } from "@agentrail/contracts";
import type { EngineOptions, Fence } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import {
  type AgentStageOutcome,
  type CompiledFactory,
  compileFactory,
  type Dispatcher,
  type FactoryDocument,
  gitChangeHash,
  type LeaseAccess,
  memoryBlobStore,
  type SchedulerOptions,
  type WorkerGrant,
  type WorkerHello,
  type WorkItemRequest,
} from "../src/index.ts";
import {
  fakeBroker,
  fakeDataPlane,
  fakeGitProxy,
  fakeModelTokens,
  hookedStore,
  manualTimers,
} from "./dispatch-fakes.ts";
import { factoryYaml, loadAgent, runnerYaml, type SetupOptions, setup } from "./fixture.ts";

/**
 * One agent stage that pushes a change: one attempt per run, and the run ends with it. `limits`:
 * the stage's own (`max_minutes` sets its hard cap: that plus ten minutes).
 */
const implementFlow = (limits?: Record<string, number>): FactoryDocument => ({
  file: ".factory/workflows/implement.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.implement", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          permissions: "workspace_write",
          outputs: ["change"],
          ...(limits ? { limits } : {}),
        },
      ],
    },
  },
});

export async function implementFactory(limits?: Record<string, number>): Promise<CompiledFactory> {
  const compiled = await compileFactory([factoryYaml(), runnerYaml, implementFlow(limits)], {
    loadAgent,
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return compiled.value;
}

export const HELLO: WorkerHello = {
  protocol: 1,
  version: "test",
  pools: ["local"],
  providers: ["docker"],
  harnesses: ["claude-code"],
  capacity: { agents: 1 },
};

/** A team coordinator's identity, which binds a store started in solo mode. */
export const TEAM = { coordinator: "mini", key: "test-key-mini" };

export const ofType = (events: FactoryEvent[], type: string) =>
  events.filter((e) => e.type === type);

/** Lets what the last call started run on (promise callbacks, not timers). */
export const settle = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Whether `work` settles within `ms` of real time. */
export const within = <T>(work: Promise<T>, ms = 300) =>
  Promise.race([
    work.then(() => "done" as const),
    new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), ms)),
  ]);

export async function coordinatorFor(
  options: {
    ttlMs?: number;
    /** The core engine's options (team mode: the coordinator's identity). */
    core?: EngineOptions;
    /** The fake git proxy's options. */
    git?: Parameters<typeof fakeGitProxy>[1];
    /** The agent stage's own limits (`max_minutes`). */
    limits?: Record<string, number>;
    /** Another factory, and the workflow `submit` starts in it (a fanout's, P2-37). */
    factory?: CompiledFactory;
    workflow?: string;
    /** The worker a run is held for (R3e N1, `SchedulerOptions.heldFor`). */
    heldFor?: SchedulerOptions["heldFor"];
    /** What the coordinator adds to each request (P2-46: a resolved profile, the context). */
    requestOptions?: SchedulerOptions["requestOptions"];
    /** The coordinator's ring of live harness events (ADR-0020 §5); a restart keeps the option. */
    sessions?: SchedulerOptions["sessions"];
    /** Workflow engine options (the team's directory), and scripted gate passes, in order. */
    engine?: SetupOptions["engine"];
    gates?: SetupOptions["gates"];
    specsFrom?: string;
    /** The repository resolver, in place of the fixture's (a pull request head, #380). */
    resolveRepo?: SchedulerOptions["resolveRepo"];
    /**
     * Runs on each coordinator process once it is built, before a restart's startup sweep: what
     * `factory up` attaches after the scheduler exists (the path reservations, P2-40b).
     */
    afterStart?(t: Awaited<ReturnType<typeof setup>>): void | Promise<void>;
  } = {},
) {
  const clock = { now: Date.parse("2026-11-27T10:00:00.000Z") };
  const mono = { now: 0 };
  const git = fakeGitProxy(clock, options.git);
  const plane = fakeDataPlane(clock);
  const models = fakeModelTokens(clock);
  const broker = fakeBroker();
  const leaseTimers = manualTimers();
  const hooked = hookedStore();
  /** Each worker's grant as the transport would prove it now; absent: it holds none. */
  const directory = new Map<NodeId, WorkerGrant>();
  /** Runs once, inside the next grant check (a slow WhoIs). */
  const hooks: { checking?: () => unknown } = {};
  const errors: unknown[] = [];
  const factory = options.factory ?? (await implementFactory(options.limits));
  const access: LeaseAccess = {
    git: {
      proxy: git.proxy,
      credential: async () => ({
        ok: true as const,
        value: { token: "test-token-forge", expiresAt: clock.now + 3_600_000 },
      }),
      reach: () => "docker" as const,
    },
    model: models.model,
    dataPlane: plane.plane,
    broker: broker.broker,
  };
  const start = async (store: EventStore, blobs = memoryBlobStore()) => {
    const started = await build(store, blobs);
    await options.afterStart?.(started);
    return started;
  };
  const build = (store: EventStore, blobs: ReturnType<typeof memoryBlobStore>) =>
    setup({
      factory,
      clock,
      store,
      blobs,
      ...(options.core ? { core: options.core } : {}),
      ...(options.ttlMs === undefined ? {} : { leaseTtlMs: options.ttlMs }),
      ...(options.engine ? { engine: options.engine } : {}),
      ...(options.gates ? { gates: options.gates } : {}),
      ...(options.specsFrom ? { specsFrom: options.specsFrom } : {}),
      scheduler: {
        localWorker: false,
        access,
        leaseTimers,
        leaseMonotonic: () => mono.now,
        onError: (e) => errors.push(e),
        ...(options.heldFor ? { heldFor: options.heldFor } : {}),
        ...(options.requestOptions ? { requestOptions: options.requestOptions } : {}),
        ...(options.sessions ? { sessions: options.sessions } : {}),
        ...(options.resolveRepo ? { resolveRepo: options.resolveRepo } : {}),
      },
    });
  let t = await start(hooked.store);
  let runs = 0;
  const c = {
    clock,
    mono,
    git,
    plane,
    models,
    broker,
    leaseTimers,
    directory,
    hooks,
    errors,
    hooked,
    get t() {
      return t;
    },
    get dispatcher() {
      return t.scheduler.workers;
    },
    /** A new coordinator process on the same store; it sweeps before it serves (ADR-0018). */
    async restart() {
      t = await start(t.store, t.blobs);
      await sweep();
    },
    submit(extra: Partial<WorkItemRequest> = {}) {
      runs += 1;
      return t.submit({
        workflow: options.workflow ?? "acme.implement",
        dedupeKey: `acme/app#${100 + runs}`,
        source: { type: "github.issue", externalId: `#${100 + runs}`, deliveryId: `w-${runs}` },
        ...extra,
      });
    },
    /** The latest lease granted for the run, and its record. */
    async granted(runId: string) {
      const events = ofType(await t.events(runId), "lease.granted");
      const leaseId = (events.at(-1)?.payload as { leaseId: string } | undefined)?.leaseId ?? "";
      const record = await t.scheduler.workers.lease(leaseId);
      if (!record) throw new Error("no lease record");
      return { leaseId, record };
    },
    /** `extra`: more of what the transport proves of it (its tailnet names, a Unix socket). */
    worker: (node: NodeId, extra: Partial<WorkerGrant> = {}): Worker => workerFor(c, node, extra),
  };
  /** The sweep, its bounded waits let through. */
  async function sweep() {
    const swept = t.scheduler.workers.sweep();
    for (let i = 0; i < 20 && (await within(swept, 5)) === "stuck"; i++) leaseTimers.fire();
    return swept;
  }
  return Object.assign(c, { sweep });
}

export type Coordinator = Awaited<ReturnType<typeof coordinatorFor>>;

/**
 * A worker behind the relay calling the dispatcher in-process: admitted before each call with the
 * grant `c.directory` holds for it, which the dispatcher asks for again (`check`) before it
 * assigns anything (R1a-H8).
 */
/** What a worker reaches of its coordinator: the dispatcher, and the grants it would prove. */
type Reach = {
  readonly dispatcher: Dispatcher;
  directory: Map<NodeId, WorkerGrant>;
  hooks: { checking?: () => unknown };
};

export function workerFor(c: Reach, node: NodeId, extra: Partial<WorkerGrant> = {}) {
  const grant: WorkerGrant = {
    key: `stable-${node}`,
    pools: ["local"],
    tags: [],
    relay: true,
    trusted: false,
    ...extra,
  };
  c.directory.set(node, grant);
  const admit = () =>
    c.dispatcher.admit(node, grant, {
      proof: node,
      async ask(proof: NodeId) {
        const hook = c.hooks.checking;
        delete c.hooks.checking;
        await hook?.();
        return c.directory.get(proof);
      },
    });
  const service = () => {
    admit();
    return c.dispatcher;
  };
  return {
    node,
    grant,
    hello: () => service().hello(node, HELLO),
    claim: (claimId: string) =>
      service().claim(node, { claimId, free: 1, waitMs: 0 }, new AbortController().signal),
    async assigned(claimId: string) {
      const r = await service().claim(
        node,
        { claimId, free: 1, waitMs: 0 },
        new AbortController().signal,
      );
      if (!r.ok || !r.value) throw new Error(`no assignment: ${JSON.stringify(r)}`);
      return r.value;
    },
    renew: (fence: Fence) => service().renew(node, fence),
    /** The Wave 4 calls of the worker protocol (ADR-0020), as this worker. */
    get live() {
      return service();
    },
    pushes: (fence: Fence) => service().pushes(node, fence),
    release: (fence: Fence) => service().release(node, fence, "shutdown"),
    report: (fence: Fence, outcome: AgentStageOutcome) =>
      service().report(node, fence, { outcome }),
    /** A submitted change whose head is `headSha`, as the worker would report it. */
    change(
      request: { repo: { slug: string; baseRef: string; baseSha: string }; pushRef?: string },
      headSha: string,
    ): AgentStageOutcome {
      const git = {
        repo: request.repo.slug,
        ref: request.pushRef ?? "",
        baseRef: request.repo.baseRef,
        baseSha: request.repo.baseSha,
        headSha,
      };
      return {
        kind: "submitted",
        artifacts: [{ name: "change", type: "git/change", hash: gitChangeHash(git), git }],
        usage: { costUsd: 0.5 },
      };
    },
  };
}

export type Worker = ReturnType<typeof workerFor>;
