import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LedgerEntry } from "@agentrail/contracts";
import { requestDigest } from "@agentrail/core";
import {
  type CaseManifest,
  cassetteKey,
  createMetaStageEvaluator,
  loadCassettes,
  type MetaPins,
  type ReplayCall,
} from "@agentrail/evals";
import type { Change, GateEvaluator } from "@agentrail/gates";
import { memoryBlobStore, scriptedEffectors, scriptedObserver } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { start } from "./stack.ts";
import { install } from "./workspace.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

it("exercises the recorded meta mining, sealed replay, independent merge and revert adapters", () => {
  execFileSync(process.execPath, ["packages/evals/src/meta/test/acceptance.ts"], {
    cwd: root,
    stdio: "pipe",
  });
}, 60000);

// Recorded inputs (issue #384): the evaluators are injected here; wiring them into the meta
// pack's composition is a later slice. The ledger row and replay cassettes follow the adapter
// acceptance script (packages/evals/src/meta/test/acceptance.ts).
const ledger = new URL("../../../../examples/ledger/ledger.jsonl", import.meta.url);
const example = JSON.parse(readFileSync(ledger, "utf8").split("\n")[0] ?? "") as LedgerEntry;
const reverted = { ...example, outcome: { ...example.outcome, value: "reverted" as const } };
const lineage = new Map([
  [reverted.runId, { classification: "unrestricted" as const, parents: [] }],
]);
const window = { from: "2026-11-01", to: "2026-12-01" };
const TARGET = ".factory/context/triage.md";
const OWNER = "factory-owner";

/** A recorded replay corpus: one holdout case, the candidate cheaper than the baseline. */
function corpus(id: string, pins: MetaPins) {
  const manifest: CaseManifest = {
    version: 1,
    classification: "unrestricted",
    trainingSources: [],
    promptSources: [],
    sources: [{ id, family: id, contentDigest: requestDigest(id), classification: "unrestricted" }],
    cases: [
      {
        id,
        split: "holdout",
        sourceIds: [id],
        baseSnapshot: requestDigest({ id }),
        expectedGates: { lint: true },
        humanOutcome: "accept",
      },
    ],
  };
  const call: ReplayCall = {
    kind: "tool",
    model: "test-scorer",
    payload: { id },
    toolSchema: null,
  };
  const entries = (["baseline", "candidate"] as const).map((variant) => ({
    key: cassetteKey({
      variant,
      caseId: id,
      baseSnapshot: requestDigest({ id }),
      configDigest: pins[variant],
      call,
      previous: null,
    }),
    response: {
      decision: "accept",
      gates: { lint: true },
      metrics: {
        acceptance: 1,
        revert_rate: 0,
        review_minutes: 1,
        cost: variant === "candidate" ? 1 : 2,
      },
    },
  }));
  const store = loadCassettes(JSON.stringify(entries));
  if (!store.ok) throw Error("Invalid cassettes");
  const calls = { [id]: [call] };
  return {
    manifestJson: JSON.stringify(manifest),
    manifestDigest: requestDigest(manifest),
    baseline: { configDigest: pins.baseline, calls },
    candidate: { configDigest: pins.candidate, calls },
    store: store.store,
  };
}

/** The recorded no-loosening verdict: it pins the proposal's baseline and candidate configs. */
function noLoosening(pinned: Map<string, MetaPins>): GateEvaluator {
  return {
    kinds: ["builtin.no_loosening"],
    tier: "static",
    async evaluate(ctx) {
      const pins: MetaPins = {
        diff: ctx.change.artifactHash,
        baseline: requestDigest({ config: "baseline" }),
        candidate: requestDigest({ config: "candidate", diff: ctx.change.artifactHash }),
        target: "cost",
      };
      pinned.set(ctx.change.artifactHash, pins);
      const link = await ctx.evidence.put({
        kind: "report",
        label: "pins",
        mediaType: "application/json",
        content: JSON.stringify(pins),
      });
      return { result: "pass", summary: "No loosening", evidence: [link] };
    },
  };
}

async function meta(entries: LedgerEntry[]) {
  const workspace = await install();
  const blobs = memoryBlobStore();
  const pinned = new Map<string, MetaPins>();
  const effectors = scriptedEffectors({});
  // The merged proposal's rollout check fails; the revert pull request stays open
  // (102: the scripted forge opened 100, and its merge of 100 advanced the counter past 101).
  const observer = scriptedObserver({
    live: { next_runs_not_worse: ["fail"] },
    pulls: { 102: ["open"] },
  });
  const stack = await start({
    ...workspace,
    blobs,
    clock: { now: Date.UTC(2026, 11, 1) },
    output: () => undefined,
    domains: {
      extra: [
        noLoosening(pinned),
        createMetaStageEvaluator({
          mining: async () => [entries, lineage, window],
          replay: async (ctx) => {
            const pins = pinned.get(ctx.change.artifactHash);
            if (!pins) throw Error("No pinned proposal");
            return [
              pins,
              corpus("holdout-context", pins),
              corpus("fresh-context", pins),
              { target: "cost", minCases: 1, noise: 0.1 },
              async () => true,
            ];
          },
        }),
      ],
    },
    effectors,
    // CODEOWNERS resolves the factory's owners from the change's paths.
    engine: {
      describeChange: async () => ({ paths: [TARGET], filesChanged: 1, linesChanged: 2 }),
    },
    changes: {
      stats: async () => undefined,
      read: async ({ git, hash }) => {
        const change: Change = {
          artifactHash: hash,
          repo: { slug: git.repo, url: "https://forge.invalid" },
          base: { ref: git.baseRef, sha: git.baseSha },
          head: { ref: git.ref, sha: git.headSha },
          files: [{ path: TARGET, status: "modified", added: 1, removed: 1, binary: false }],
          author: { kind: "bot", login: "agent" },
          labels: [],
        };
        return {
          ok: true,
          value: { change, reader: { patch: async () => "", readFile: async () => null } },
        };
      },
    },
    scheduler: {
      resolverInputs: async () => ({ codeowners: `* @${OWNER}\n` }),
      observer,
    },
  });
  return { workspace, stack, blobs, effectors, observer };
}

it("ends the installed meta workflow as no_op when mining finds nothing", async () => {
  const { workspace, stack } = await meta([]);
  try {
    const id = await stack.submit("meta.improve");
    await stack.scheduler.drain();
    const run = await stack.engine.view(id);
    expect(run?.status).toBe("no_op");
    expect(run?.artifacts.findings).toBeUndefined();
    expect(Object.keys(run?.effects ?? {})).toHaveLength(0);
  } finally {
    await stack.close();
    await workspace.close();
  }
});

it("runs the installed meta workflow from mining through approval, rollout and revert", async () => {
  const { workspace, stack, blobs, effectors, observer } = await meta([reverted]);
  try {
    const id = await stack.submit("meta.improve");
    await stack.scheduler.drain();
    let run = await stack.engine.view(id);
    // Mining published its findings, the proposal passed its gates, and the sealed replay
    // published its report: the run waits for the factory's owners.
    expect(run?.artifacts.findings?.stage.id).toBe("mine");
    const findings = JSON.parse(
      new TextDecoder().decode((await blobs.get(run?.artifacts.findings?.hash ?? ""))?.content),
    ) as { findings: unknown[] };
    expect(findings.findings.length).toBeGreaterThan(0);
    expect(run?.artifacts.proposal?.stage.id).toBe("propose");
    expect(run?.artifacts.eval_report?.stage.id).toBe("evaluate");
    const report = JSON.parse(
      new TextDecoder().decode((await blobs.get(run?.artifacts.eval_report?.hash ?? ""))?.content),
    ) as MetaPins;
    expect(report.diff).toBe(run?.artifacts.proposal?.hash);
    expect(effectors.calls.map((c) => c.effect)).toEqual(["github.open_pull_request"]);
    expect(run?.current).toMatchObject({ kind: "approval", stage: { id: "approve" } });

    // A CODEOWNER of .factory/ approves the proposal and its evaluation together.
    const approval = await stack.approve(id, OWNER);
    expect(approval.bindsTo.map((b) => b.name).sort()).toEqual(["eval_report", "proposal"]);
    await stack.scheduler.drain();

    run = await stack.engine.view(id);
    // Merged, then the rollout check failed: a revert pull request is open for human review.
    expect(effectors.calls.map((c) => c.effect)).toEqual([
      "github.open_pull_request",
      "github.merge_pull_request",
      "github.revert",
    ]);
    expect(observer.calls.some((c) => c.kind === "live")).toBe(true);
    expect(run?.status).toBe("rolling_back");
    expect(run?.current).toMatchObject({ kind: "rollback", stage: { id: "watch" } });
    // Never auto-approved: one human decision, by the owner.
    const approvals = Object.values(run?.approvals ?? {});
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.auto).toBeUndefined();
    expect(approvals[0]?.decisions.map((d) => d.actor)).toEqual([
      expect.objectContaining({ id: OWNER }),
    ]);
  } finally {
    await stack.close();
    await workspace.close();
  }
}, 60000);
