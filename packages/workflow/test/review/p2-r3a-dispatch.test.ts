/**
 * P2-R3a's dispatcher findings (Wave 3b, P2-F45), through the dispatcher's `WorkerService` with
 * the fake git proxy, data plane, model tokens and broker, and the coordinator's clocks driven by
 * the test (dispatch-harness.ts):
 *
 * - H9: a branch's report and a blackboard note are admitted against the branch's lease in the
 *   transaction that records them, a blackboard read checks the branch is still running, and an
 *   identical retry of what was recorded gets its first answer;
 * - M2: a claim id keeps the scope it was claimed with (one run, or any) across a restart;
 * - L1: the blackboard is read a page at a time, with a revision cursor;
 * - `WorkerHello.mcp` (Wave 3b-0): an attempt whose profile names MCP servers goes only to a
 *   worker whose sandboxes reach the coordinator's MCP gateway, or to the local worker.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  BLACKBOARD_PAGE,
  type ChangeStats,
  type CompiledFactory,
  compileFactory,
  type FactoryDocument,
  type GitChange,
  type WorkClaim,
} from "../../src/index.ts";
import {
  type Coordinator,
  coordinatorFor,
  HELLO,
  ofType,
  type Worker,
} from "../dispatch-harness.ts";
import { factoryYaml, loadAgent, runnerYaml, setup } from "../fixture.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const TTL = 6_000;

const agentStage = {
  kind: "agent",
  agent: "implementer",
  permissions: "workspace_write",
  outputs: ["change"],
};

const workflow = (name: string, stages: unknown[]): FactoryDocument => ({
  file: `.factory/workflows/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name, version: 1 },
    spec: { artifacts: { change: { type: "git/change" } }, stages },
  },
});

const fanout = workflow("acme.fanout", [
  {
    id: "generate",
    kind: "fanout",
    width: 2,
    share: "blackboard",
    stage: agentStage,
    select: { strategy: "best_by", by: "-diff.lines" },
  },
]);

const tracker: FactoryDocument = {
  file: ".factory/profiles/tracker.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name: "tracker" },
    spec: {
      mcp: [{ server: "tracker", tools: ["list_issues"] }],
      context: { budget_tokens: 4000 },
    },
  },
};

const withMcp = workflow("acme.mcp", [{ id: "implement", ...agentStage, profile: "tracker" }]);
const plain = workflow("acme.plain", [{ id: "implement", ...agentStage }]);

async function factory(): Promise<CompiledFactory> {
  const pools = {
    local: { providers: [{ type: "docker", isolation: "container" }], max_concurrent_runs: 4 },
  };
  const r = await compileFactory(
    [factoryYaml({ pools }), runnerYaml, fanout, tracker, withMcp, plain],
    { loadAgent },
  );
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

async function start(workflowName = "acme.fanout") {
  const c = await coordinatorFor({ factory: await factory(), workflow: workflowName, ttlMs: TTL });
  const alice = c.worker("alice-mbp");
  const bob = c.worker("bob-mbp");
  await alice.hello();
  await bob.hello();
  return { c, alice, bob };
}

let runs = 0;
async function submit(c: Coordinator, workflowName: string) {
  runs += 1;
  const runId = await c.t.submit({
    workflow: workflowName,
    dedupeKey: `acme/app#${700 + runs}`,
    source: { type: "github.issue", externalId: `#${700 + runs}`, deliveryId: `r3a-${runs}` },
  });
  await c.t.drain();
  return runId;
}

const STATS: ChangeStats = { paths: ["src/a.ts"], linesChanged: 3, filesChanged: 1 };

/**
 * The change statistics read for `branch`'s change: unknown at its first read (so the next
 * decision's preparation reads them again), then, at that second read, `then` runs first: the
 * coordinator's clock moves past a sibling's lease while its command is prepared.
 */
function slowSecondRead(c: Coordinator, branch: string, then: () => void) {
  let reads = 0;
  c.t.engine.options.describeChange = async (git: GitChange) => {
    if (!git.ref.endsWith(`/${branch}`)) return STATS;
    reads += 1;
    if (reads === 1) return undefined;
    then();
    return STATS;
  };
}

const events = (c: Coordinator, runId: string) => c.t.events(runId);
const branchEvents = (all: FactoryEvent[], type: string, branch: string) =>
  all.filter(
    (e) =>
      e.type === type &&
      ((e.payload as { stage?: { branch?: string } }).stage?.branch === branch ||
        (e.payload as { branch?: string }).branch === branch),
  );

describe("R3a H9: a branch's lease is checked in the transaction that records its work", () => {
  it("refuses a report whose lease ran out while it was prepared, records nothing, and keeps no receipt", async () => {
    const { c, alice, bob } = await start();
    const runId = await submit(c, "acme.fanout");
    const a = await alice.assigned("a-1");
    const b = await bob.assigned("b-1");
    // b2 reports first; its change's statistics can't be read yet.
    slowSecondRead(c, "b2", () => {
      c.clock.now += TTL + 1_000;
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    // b1's report is checked under its live lease; preparing its decision reads b2's change
    // again, and meanwhile b1's lease runs out (no renewal: its timers don't fire).
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    const report = await alice.report(a.lease.fence, alice.change(a.request, sha(1)));
    expect(report).toMatchObject({ ok: false, error: { code: "stale_fence", reason: "expired" } });
    const all = await events(c, runId);
    expect(branchEvents(all, "stage.submitted", "b1")).toHaveLength(0);
    expect(branchEvents(all, "fanout.branch_completed", "b1")).toHaveLength(0);
    // No receipt: a retry isn't answered as recorded.
    expect(await c.t.engine.core.receipt(`outcome:${a.lease.leaseId}`)).toBeUndefined();
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    // The sweep reclaims b1, and the branch is offered again.
    await c.sweep();
    const expired = ofType(await events(c, runId), "lease.expired").map(
      (e) => (e.payload as { leaseId: string }).leaseId,
    );
    expect(expired).toEqual([a.lease.leaseId]);
    expect((await c.t.view(runId)).fanout?.branches.map((x) => x.phase)).toEqual(["ready", "done"]);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("answers an identical retry of a recorded report with its first answer after the lease ended", async () => {
    const { c, alice } = await start();
    await submit(c, "acme.fanout");
    const a = await alice.assigned("a-1");
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    c.clock.now += TTL * 3;
    expect(await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).toEqual({
      ok: true,
      value: { leaseId: a.lease.leaseId, duplicate: true },
    });
  });

  it("refuses a note whose lease ran out while it was prepared, and records none", async () => {
    const { c, alice, bob } = await start();
    const runId = await submit(c, "acme.fanout");
    const a = await alice.assigned("a-1");
    const b = await bob.assigned("b-1");
    slowSecondRead(c, "b2", () => {
      c.clock.now += TTL + 1_000;
    });
    c.git.push(b.access.git?.id ?? "", b.request.pushRef ?? "", sha(2));
    expect((await bob.report(b.lease.fence, bob.change(b.request, sha(2)))).ok).toBe(true);
    const note = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, {
      text: "The tokenizer is the hot path.",
    });
    expect(note).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    expect(ofType(await events(c, runId), "blackboard.note_appended")).toHaveLength(0);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("refuses a blackboard read once the run is canceled, though the lease hasn't run out", async () => {
    const { c, alice } = await start();
    const runId = await submit(c, "acme.fanout");
    const a = await alice.assigned("a-1");
    const first = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, {
      text: "Note one.",
    });
    expect(first.ok).toBe(true);
    expect((await c.dispatcher.blackboard.read("alice-mbp", a.lease.fence)).ok).toBe(true);
    expect((await c.t.act(runId, { kind: "cancel" }, { kind: "user", id: "requester" })).ok).toBe(
      true,
    );
    expect(await c.dispatcher.blackboard.read("alice-mbp", a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "canceled" },
    });
  });

  it("answers an identical retry of a recorded note with its first answer after the lease ended", async () => {
    const { c, alice } = await start();
    const runId = await submit(c, "acme.fanout");
    const a = await alice.assigned("a-1");
    const note = { text: "Profile: 61% in quote scanning." };
    const first = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, note);
    expect(first.ok).toBe(true);
    c.clock.now += TTL * 3;
    expect(await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, note)).toEqual(first);
    // A new note under the ended lease is refused, and the retry recorded nothing more.
    expect(
      await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, {
        text: "Another.",
        ...(first.ok ? { previousDigest: first.value.digest } : {}),
      }),
    ).toMatchObject({ ok: false, error: { code: "stale_fence" } });
    // Someone else's worker gets no answer from the receipt.
    expect(await c.dispatcher.blackboard.append("bob-mbp", a.lease.fence, note)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect(ofType(await events(c, runId), "blackboard.note_appended")).toHaveLength(1);
  });
});

describe("R3a L1: the blackboard is read a page at a time", () => {
  it("bounds a read of a large board, and pages through every note with a revision cursor", async () => {
    const { c, alice } = await start();
    await submit(c, "acme.fanout");
    const a = await alice.assigned("a-1");
    const total = BLACKBOARD_PAGE * 2 + 7;
    let digest: string | undefined;
    for (let i = 1; i <= total; i++) {
      const r = await c.dispatcher.blackboard.append("alice-mbp", a.lease.fence, {
        text: `Note ${i}.`,
        ...(digest === undefined ? {} : { previousDigest: digest }),
      });
      if (!r.ok) throw new Error(JSON.stringify(r));
      digest = r.value.digest;
    }
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await c.dispatcher.blackboard.read("alice-mbp", a.lease.fence, {
        ...(after === undefined ? {} : { after }),
      });
      if (!page.ok) throw new Error(JSON.stringify(page));
      pages += 1;
      expect(page.value.notes.length).toBeLessThanOrEqual(BLACKBOARD_PAGE);
      // The board's head revision, which a note is written over, is on every page.
      expect(page.value.digest).toBe(digest);
      seen.push(...page.value.notes.map((n) => n.text));
      if (page.value.next === undefined) break;
      expect(page.value.next).toBe(page.value.notes.at(-1)?.digest);
      after = page.value.next;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => `Note ${i + 1}.`));
    // A smaller page, and a cursor this board never had.
    const small = await c.dispatcher.blackboard.read("alice-mbp", a.lease.fence, { limit: 5 });
    expect(small.ok && small.value.notes.map((n) => n.text)).toEqual([
      "Note 1.",
      "Note 2.",
      "Note 3.",
      "Note 4.",
      "Note 5.",
    ]);
    expect(
      await c.dispatcher.blackboard.read("alice-mbp", a.lease.fence, {
        after: `sha256:${"0".repeat(64)}`,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    // Read from the latest revision: nothing new yet.
    if (digest === undefined) throw new Error("no notes");
    const none = await c.dispatcher.blackboard.read("alice-mbp", a.lease.fence, { after: digest });
    expect(none).toEqual({ ok: true, value: { notes: [], digest } });
  });
});

const claim = (c: Coordinator, w: Worker, claimId: string, runId?: string) => {
  const body: WorkClaim = { claimId, free: 1, waitMs: 0 };
  const signal = new AbortController().signal;
  return runId === undefined
    ? c.dispatcher.claim(w.node, body, signal)
    : c.dispatcher.claimRun(runId, w.node, body, signal);
};

describe("R3a M2: a claim id keeps its scope across a restart", () => {
  it("refuses an unrestricted retry of a claim for one run, and hands nothing back", async () => {
    const { c, alice } = await start("acme.plain");
    const runId = await submit(c, "acme.plain");
    const a = await claim(c, alice, "k", runId);
    if (!a.ok || !a.value) throw new Error("no assignment");
    await c.restart();
    await alice.hello();
    expect(await claim(c, alice, "k")).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    // The first lease is live and untouched.
    expect(ofType(await events(c, runId), "lease.released")).toHaveLength(0);
    expect(c.git.closes).toEqual([]);
    expect((await c.dispatcher.lease(a.value.lease.leaseId))?.closed).toBeUndefined();
    expect((await alice.renew(a.value.lease.fence)).ok).toBe(true);
  });

  it("refuses a retry for its awarded run of a claim for any run, and hands nothing back", async () => {
    const { c, alice } = await start("acme.plain");
    const runId = await submit(c, "acme.plain");
    const a = await claim(c, alice, "k");
    if (!a.ok || !a.value) throw new Error("no assignment");
    expect(a.value.request.runId).toBe(runId);
    await c.restart();
    await alice.hello();
    expect(await claim(c, alice, "k", runId)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect(ofType(await events(c, runId), "lease.released")).toHaveLength(0);
    expect(c.git.closes).toEqual([]);
    expect((await alice.renew(a.value.lease.fence)).ok).toBe(true);
  });

  it("still hands back an unrenewed lease when the retry has the claim's own scope", async () => {
    const { c, alice } = await start("acme.plain");
    const runId = await submit(c, "acme.plain");
    const a = await claim(c, alice, "k");
    if (!a.ok || !a.value) throw new Error("no assignment");
    await c.restart();
    await alice.hello();
    expect(await claim(c, alice, "k")).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "released" },
    });
    expect(ofType(await events(c, runId), "lease.released")).toHaveLength(1);
  });
});

describe("WorkerHello.pullRequestHead: a request with a head goes to workers that check it out", () => {
  it("refuses the hand-over to a worker without it, whatever the source, and gives it to one with", async () => {
    const inspect: FactoryDocument = {
      file: ".factory/workflows/acme.inspect.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.inspect", version: 1 },
        spec: {
          artifacts: { notes: { type: "text/notes" } },
          stages: [
            {
              id: "inspect",
              kind: "agent",
              agent: "implementer",
              permissions: "read_only",
              outputs: ["notes"],
            },
          ],
        },
      },
    };
    const pools = {
      local: { providers: [{ type: "docker", isolation: "container" }], max_concurrent_runs: 4 },
    };
    const compiled = await compileFactory([factoryYaml({ pools }), runnerYaml, inspect], {
      loadAgent,
    });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
    const head = { ref: "refs/pull/7/head", sha: "b".repeat(40) };
    const c = await coordinatorFor({
      factory: compiled.value,
      workflow: "acme.inspect",
      ttlMs: TTL,
      // Not a pull request source: only the built request says there is a head.
      resolveRepo: async (slug) => ({
        ok: true,
        value: {
          cloneUrl: `https://github.example/${slug}.git`,
          baseRef: "main",
          baseSha: "a".repeat(40),
          head,
        },
      }),
    });
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    expect((await c.dispatcher.hello(bob.node, { ...HELLO, pullRequestHead: true })).ok).toBe(true);
    const runId = await submit(c, "acme.inspect");
    expect(await claim(c, alice, "a-1")).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    const b = await claim(c, bob, "b-1");
    expect(b.ok && b.value?.request.runId).toBe(runId);
    expect(b.ok && b.value?.request.repo.head).toEqual(head);
  });
});

describe("WorkerHello.mcp: MCP attempts go to workers that reach the gateway", () => {
  it("leaves an MCP attempt to a worker that says mcp, and gives a plain one to any", async () => {
    const { c, alice, bob } = await start("acme.mcp");
    // Bob's sandboxes reach the coordinator's MCP gateway; Alice's don't.
    expect((await c.dispatcher.hello(bob.node, { ...HELLO, mcp: true })).ok).toBe(true);
    const mcpRun = await submit(c, "acme.mcp");
    // Alice is never given it: the attempt waits as any attempt no worker fits does.
    expect(await claim(c, alice, "a-1")).toEqual({ ok: true, value: null });
    expect((await c.t.view(mcpRun)).current).toMatchObject({ kind: "agent", phase: "ready" });
    const b = await claim(c, bob, "b-1");
    expect(b.ok && b.value?.request.runId).toBe(mcpRun);
    // A plain attempt still goes to Alice.
    const plainRun = await submit(c, "acme.plain");
    const a = await claim(c, alice, "a-2");
    expect(a.ok && a.value?.request.runId).toBe(plainRun);
  });

  it("never gives an MCP attempt to a worker without mcp, even when it is the only one", async () => {
    const { c, alice } = await start("acme.mcp");
    const runId = await submit(c, "acme.mcp");
    for (const id of ["a-1", "a-2"])
      expect(await claim(c, alice, id)).toEqual({ ok: true, value: null });
    expect(ofType(await events(c, runId), "lease.granted")).toHaveLength(0);
    // The same worker saying mcp gets it.
    expect((await c.dispatcher.hello(alice.node, { ...HELLO, mcp: true })).ok).toBe(true);
    const a = await claim(c, alice, "a-3");
    expect(a.ok && a.value?.request.runId).toBe(runId);
  });

  it("runs an MCP attempt on the coordinator's own local worker", async () => {
    const t = await setup({ factory: await factory(), specsFrom: "acme.mcp" });
    const runId = await t.submit({ workflow: "acme.mcp" });
    await t.drain();
    expect(t.executor.requests.map((r) => r.runId)).toEqual([runId]);
    expect((await t.view(runId)).status).toBe("succeeded");
  });
});
