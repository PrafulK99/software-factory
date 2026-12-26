/**
 * A pull request's head on the request (#380): the work item reaches the repository resolver,
 * and a head the resolver returns reaches only a read-only stage.
 */

import type { WorkItem } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { fits } from "../src/dispatch/matching.ts";
import type { FactoryDocument } from "../src/index.ts";
import { setup } from "./fixture.ts";

const HEAD = { ref: "refs/pull/7/head", sha: "b".repeat(40) };

const flow = (permissions: "read_only" | "workspace_write"): FactoryDocument => ({
  file: ".factory/workflows/inspect.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.inspect", version: 1 },
    spec: {
      params: { head_sha: "", base_sha: "" },
      artifacts:
        permissions === "read_only"
          ? { notes: { type: "text/notes" } }
          : { change: { type: "git/change" } },
      stages: [
        {
          id: "inspect",
          kind: "agent",
          agent: "implementer",
          permissions,
          outputs: [permissions === "read_only" ? "notes" : "change"],
        },
      ],
    },
  },
});

async function run(permissions: "read_only" | "workspace_write") {
  const seen: (WorkItem | undefined)[] = [];
  const t = await setup({
    docs: [flow(permissions)],
    scheduler: {
      resolveRepo: async (slug, _signal, workItem) => {
        seen.push(workItem);
        return {
          ok: true,
          value: {
            cloneUrl: `https://github.example/${slug}.git`,
            baseRef: "main",
            baseSha: "a".repeat(40),
            head: HEAD,
          },
        };
      },
    },
  });
  const runId = await t.submit({ workflow: "acme.inspect" });
  await t.drain();
  return { t, runId, seen };
}

it("passes the work item to the resolver and puts the head on a read-only stage's request", async () => {
  const { t, seen } = await run("read_only");
  expect(seen[0]?.repo).toBe("acme/app");
  expect(t.executor.requests[0]?.repo.head).toEqual(HEAD);
});

it("refuses a head for a workspace_write stage with pull_request_head_read_only", async () => {
  const { t, runId } = await run("workspace_write");
  expect(t.executor.requests).toHaveLength(0);
  const events = await t.events(runId);
  const completed = events.filter((e) => e.type === "stage.completed");
  expect(completed.map((e) => e.payload)).toMatchObject([
    { error: { code: "pull_request_head_read_only" } },
  ]);
  // Not retryable: one attempt, no retry scheduled.
  expect(events.filter((e) => e.type === "stage.retry_scheduled")).toEqual([]);
  expect(events.filter((e) => e.type === "lease.granted")).toHaveLength(1);
});

it("does not retry a request the resolver says can't be built (retryable: false)", async () => {
  const t = await setup({
    docs: [flow("read_only")],
    scheduler: {
      resolveRepo: async () => ({
        ok: false,
        error: { code: "pull_request_invalid", message: "bad params", retryable: false },
      }),
    },
  });
  const runId = await t.submit({ workflow: "acme.inspect" });
  await t.drain();
  const events = await t.events(runId);
  expect(events.filter((e) => e.type === "stage.completed").map((e) => e.payload)).toMatchObject([
    { error: { code: "pull_request_invalid" } },
  ]);
  expect(events.filter((e) => e.type === "stage.retry_scheduled")).toEqual([]);
  expect(events.filter((e) => e.type === "lease.granted")).toHaveLength(1);
});

it("gives a pull request's stage only to a worker that says it checks out the head", () => {
  const grant = { pools: "*", tags: "*", trusted: false } as unknown as Parameters<typeof fits>[0];
  const pool = { name: "default", limit: undefined, spec: undefined, harness: "fake", mcp: false };
  const said = (pullRequestHead?: true) => ({
    hello: {
      protocol: 1 as const,
      version: "test",
      pools: ["*"],
      providers: ["*"],
      harnesses: ["*"],
      capacity: { agents: 1 },
      ...(pullRequestHead && { pullRequestHead }),
    },
    pools: ["*"],
  });
  // An older worker would ignore `repo.head` and review the base.
  expect(fits(grant, said(), { ...pool, prHead: true })).toBe(false);
  expect(fits(grant, said(true), { ...pool, prHead: true })).toBe(true);
  // The coordinator's own worker is this version.
  expect(fits({ ...grant, trusted: true }, said(), { ...pool, prHead: true })).toBe(true);
  // Any other stage is unaffected.
  expect(fits(grant, said(), pool)).toBe(true);
});

it("refuses a pull request's work item unless the resolver pins the head its intake recorded", async () => {
  const outcome = async (head: typeof HEAD | undefined, baseSha = "a".repeat(40)) => {
    const t = await setup({
      docs: [flow("read_only")],
      scheduler: {
        resolveRepo: async (slug) => ({
          ok: true,
          value: {
            cloneUrl: `https://github.example/${slug}.git`,
            baseRef: "main",
            baseSha,
            ...(head && { head }),
          },
        }),
      },
    });
    const runId = await t.submit({
      workflow: "acme.inspect",
      source: {
        type: "github.pull_request_opened",
        externalId: "acme/app#7",
        url: "https://github.example/acme/app/pull/7",
        deliveryId: "pull-7",
      },
      params: { head_sha: HEAD.sha, base_sha: "a".repeat(40) },
    });
    await t.drain();
    const completed = (await t.events(runId)).filter((e) => e.type === "stage.completed");
    return { requests: t.executor.requests.length, completed: completed.map((e) => e.payload) };
  };
  // A resolver that ignores the work item would have the stage review the base.
  const none = await outcome(undefined);
  expect(none.requests).toBe(0);
  expect(none.completed).toMatchObject([{ error: { code: "pull_request_invalid" } }]);
  const other = await outcome({ ...HEAD, sha: "c".repeat(40) });
  expect(other.requests).toBe(0);
  expect(other.completed).toMatchObject([{ error: { code: "pull_request_invalid" } }]);
  // The right head on another base (the default branch's tip) would diff against the wrong commit.
  const base = await outcome(HEAD, "d".repeat(40));
  expect(base.requests).toBe(0);
  expect(base.completed).toMatchObject([{ error: { code: "pull_request_invalid" } }]);
  expect((await outcome(HEAD)).requests).toBe(1);
});
