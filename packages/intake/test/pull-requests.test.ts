/** `github.pull_request_opened` and `github.pull_request_synchronized`: pull requests as work. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRef } from "@agentrail/contracts";
import type { FakePR } from "@agentrail/github/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compileWorkSources,
  createPoller,
  createWorkIntake,
  type WorkIntakeOptions,
  type WorkSourceConfig,
} from "../src/index.ts";
import { forge as prForge, repo, sha } from "./forge.ts";
import { fakeCoordinator, type IssueForge, issueForge } from "./issue-forge.ts";

let prs: Awaited<ReturnType<typeof prForge>>;
let gh: IssueForge;
let coordinator: ReturnType<typeof fakeCoordinator>;
let dir: string;
let now: number;
let errors: string[];

const opened: WorkSourceConfig = {
  id: "pr_opened",
  type: "github.pull_request_opened",
  filter: { repos: [repo] },
  workflow: "dev.review",
};
const synced: WorkSourceConfig = {
  id: "pr_synced",
  type: "github.pull_request_synchronized",
  filter: { repos: [repo] },
  workflow: "dev.review@2",
};

function pr(number: number, fields: Partial<FakePR> = {}): FakePR {
  return {
    number,
    title: "Add a thing",
    body: "It adds a thing.",
    base: { ref: "main", sha: sha("b") },
    head: { ref: "feature", sha: sha("a") },
    files: [],
    user: { login: "dev", type: "User" },
    ...fields,
  };
}
const add = (number: number, fields: Partial<FakePR> = {}) => {
  const p = pr(number, fields);
  prs.pulls.push(p);
  return p;
};
const push = (p: FakePR, letter: string) => {
  p.head = { ...p.head, sha: sha(letter) };
};

beforeEach(async () => {
  prs = await prForge();
  gh = issueForge();
  gh.grant("dev", "write");
  gh.grant("contrib", "read");
  coordinator = fakeCoordinator();
  dir = mkdtempSync(join(tmpdir(), "sf-380-"));
  now = Date.UTC(2026, 10, 25, 12, 0, 30);
  errors = [];
  listings = 0;
  failListing = -1;
  onDetail = undefined;
});
afterEach(async () => {
  await prs.close();
  rmSync(dir, { force: true, recursive: true });
});

// One host: pull requests from the PR fake, permissions from the issue fake.
let listings = 0;
let failListing = -1;
let onDetail: (() => void) | undefined;
const fetcher = async (url: URL, init: RequestInit) => {
  if (url.pathname === `/repos/${repo}/pulls`) {
    if (++listings === failListing) return new Response("down", { status: 500 });
  } else if (url.pathname.startsWith(`/repos/${repo}/pulls/`)) onDetail?.();
  return url.pathname.includes("/pulls")
    ? prs.connection.fetch(url, init)
    : gh.connection.fetch(new URL(url.pathname + url.search, gh.connection.baseUrl), init);
};
const cursorText = (file = "work.json") => readFileSync(join(dir, file), "utf8");
const trackedNumbers = (file = "work.json") =>
  Object.keys(JSON.parse(cursorText(file)).work.pulls[repo].tracked);

function intake(work: Partial<WorkIntakeOptions> = {}) {
  return createWorkIntake({
    ...prs.connection,
    fetch: fetcher,
    cursorPath: join(dir, "work.json"),
    now: () => now,
    onError: (m) => errors.push(m),
    coordinator,
    sources: [opened, synced],
    ...work,
  });
}
async function once(work: Partial<WorkIntakeOptions> = {}) {
  const p = intake(work);
  await p.poll();
  await p.close();
}
const outcomes = () => coordinator.recorded.map((r) => `${r.externalId} ${r.outcome} ${r.reason}`);
const params = (head: string, extra: Record<string, unknown> = {}) => ({
  pr_number: 1,
  base_ref: "main",
  base_sha: sha("b"),
  head_ref: "feature",
  head_sha: sha(head),
  is_fork: false,
  draft: false,
  ...extra,
});

describe("pull request intake", () => {
  it("submits an opened pull request with its params", async () => {
    add(1, { labels: ["bug", "area"] });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_opened`]);
    expect(coordinator.submitted).toEqual([
      {
        source: {
          type: "github.pull_request_opened",
          externalId: `${repo}#1`,
          url: `https://github.example/${repo}/pull/1`,
          deliveryId: coordinator.recorded[0]?.deliveryId,
        },
        title: "Add a thing",
        body: "It adds a thing.",
        requester: { kind: "user", id: "dev", displayName: "dev" },
        repo,
        labels: ["area", "bug"],
        params: params("a"),
        workflow: "dev.review",
        dedupeKey: `github.example/${repo}#1@${sha("a")}`,
      },
    ]);
    expect(coordinator.recorded[0]).toMatchObject({
      sourceType: "github.pull_request_opened",
      sourceId: "pr_opened",
      workflow: "dev.review",
      workItemId: "w_1",
    });
    expect(
      validateRef("events.schema.json#/$defs/IntakeEventReceivedPayload", coordinator.recorded[0])
        .ok,
    ).toBe(true);
  });

  it("submits a new head once under synchronized, and an unchanged head never again", async () => {
    const p = add(1);
    const poller = intake();
    await poller.poll();
    await poller.poll();
    push(p, "c");
    await poller.poll();
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([
      `${repo}#1 matched pull_request_opened`,
      `${repo}#1 matched pull_request_synchronized`,
    ]);
    expect(coordinator.submitted[1]).toMatchObject({
      source: { type: "github.pull_request_synchronized" },
      workflow: "dev.review@2",
      params: params("c"),
      dedupeKey: `github.example/${repo}#1@${sha("c")}`,
    });
  });

  it("records a returning head as already submitted, and starts nothing for a reopen at an unchanged head", async () => {
    const p = add(1);
    const poller = intake();
    await poller.poll();
    push(p, "c");
    await poller.poll();
    push(p, "a");
    await poller.poll();
    prs.closed.set(1, false);
    await poller.poll();
    prs.closed.delete(1);
    now += 1_000;
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([
      `${repo}#1 matched pull_request_opened`,
      `${repo}#1 matched pull_request_synchronized`,
      `${repo}#1 duplicate already_submitted`,
    ]);
    const ids = coordinator.recorded.map((r) => r.deliveryId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(coordinator.items.size).toBe(2);
  });

  it("skips a draft, then submits once it is ready as an opened pull request", async () => {
    const p = add(1, { draft: true });
    const poller = intake();
    await poller.poll();
    expect(outcomes()).toEqual([`${repo}#1 ignored pull_request_draft`]);
    p.draft = false;
    await poller.poll();
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([
      `${repo}#1 ignored pull_request_draft`,
      `${repo}#1 matched pull_request_opened`,
    ]);
    expect(coordinator.submitted).toHaveLength(1);
  });

  it("submits a draft when the source sets drafts: true", async () => {
    add(1, { draft: true });
    await once({ sources: [{ ...opened, filter: { repos: [repo], drafts: true } }] });
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_opened`]);
    expect(coordinator.submitted[0]?.params).toEqual(params("a", { draft: true }));
  });

  it("ignores the factory's own branches, but not a fork's branch of that name", async () => {
    add(1, { head: { ref: "factory/run_1/implement", sha: sha("a") } });
    add(2, { head: { ref: "factory/x", sha: sha("a"), repo: "someone/widget" } });
    await once();
    expect(outcomes()).toEqual([
      `${repo}#1 ignored factory_branch`,
      `${repo}#2 matched pull_request_opened`,
    ]);
  });

  it("marks a fork, and rejects its author by default", async () => {
    add(1, {
      user: { login: "contrib", type: "User" },
      head: { ref: "f", sha: sha("a"), repo: "Contrib/Widget" },
    });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 rejected requester_not_admitted`]);
    expect(coordinator.submitted).toEqual([]);
  });

  it("admits a fork author when the source lowers requester_roles", async () => {
    add(1, {
      user: { login: "contrib", type: "User" },
      head: { ref: "f", sha: sha("a"), repo: "Contrib/Widget" },
    });
    await once({
      sources: [{ ...opened, admission: { requester_roles: ["read"] } }],
    });
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_opened`]);
    expect(coordinator.submitted[0]?.params).toEqual(params("a", { head_ref: "f", is_fork: true }));
    expect(coordinator.submitted[0]?.requester.id).toBe("contrib");
  });

  it("treats the same repository in another case as not a fork, and a deleted fork as one", async () => {
    add(1, { head: { ref: "f", sha: sha("a"), repo: "ACME/Widget" } });
    add(2, { head: { ref: "g", sha: sha("a"), repo: null } });
    await once();
    expect(coordinator.submitted.map((s) => s.params?.is_fork)).toEqual([false, true]);
  });

  it("filters by label and author, without evaluating what it skips", async () => {
    const p = add(1, { labels: ["other"] });
    add(2, { labels: ["review"], user: { login: "dev2", type: "User" } });
    add(3, { labels: ["Review"] });
    gh.grant("dev2", "write");
    const sources = [
      { ...opened, filter: { repos: [repo], labels: ["review"], authors: ["DEV"] } },
    ];
    const poller = intake({ sources });
    await poller.poll();
    expect(outcomes()).toEqual([
      `${repo}#1 ignored label_missing`,
      `${repo}#2 ignored author_not_listed`,
      `${repo}#3 matched pull_request_opened`,
    ]);
    p.labels = ["review"]; // labelled later: still its first evaluation
    await poller.poll();
    await poller.close();
    expect(outcomes().at(-1)).toBe(`${repo}#1 matched pull_request_opened`);
  });

  it("evaluates when through the injected CEL, with the pull_request binding", async () => {
    add(1, { title: "skip me" });
    add(2);
    await once({
      sources: [{ ...opened, when: "pull_request.title != 'skip me'" }],
      admission: { dedupe_key: "pr:{{ pull_request.number }}:{{ pull_request.head_sha }}" },
      cel: (expression, bindings) => {
        const b = bindings as {
          pull_request: { number: number; title: string; head_sha: string };
        };
        if (expression === "pull_request.title != 'skip me'")
          return { ok: true, value: b.pull_request.title !== "skip me" };
        if (expression === "pull_request.number") return { ok: true, value: b.pull_request.number };
        if (expression === "pull_request.head_sha")
          return { ok: true, value: b.pull_request.head_sha };
        return { ok: false, error: "unknown" };
      },
    });
    expect(outcomes()).toEqual([
      `${repo}#1 ignored when_false`,
      `${repo}#2 matched pull_request_opened`,
    ]);
    expect(coordinator.submitted[0]?.dedupeKey).toBe(`pr:2:${sha("a")}`);
  });

  it("records a coordinator duplicate", async () => {
    add(1);
    coordinator.items.set(`github.example/${repo}#1@${sha("a")}`, "w_existing");
    await once();
    expect(outcomes()).toEqual([`${repo}#1 duplicate dedupe_key_exists`]);
    expect(coordinator.recorded[0]?.workItemId).toBe("w_existing");
  });

  it("retries a failed submit with backoff, then submits once", async () => {
    add(1);
    coordinator.failSubmit.push("coordinator down");
    const poller = intake();
    await poller.poll();
    expect(outcomes()).toEqual([]);
    expect(errors.some((e) => e.includes("coordinator down"))).toBe(true);
    await poller.poll(); // inside the backoff
    expect(coordinator.submitted).toHaveLength(0);
    now += 2_000;
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_opened`]);
    expect(coordinator.submitted).toHaveLength(1);
  });

  it("gives up after three failed attempts", async () => {
    add(1);
    coordinator.failSubmit.push("down", "down", "down");
    const poller = intake();
    for (let i = 0; i < 4; i++) {
      await poller.poll();
      now += 60_000;
    }
    await poller.close();
    expect(errors.filter((e) => e.includes("automatic retries stopped"))).toHaveLength(1);
    expect(coordinator.submitted).toEqual([]);
  });

  it("does not submit twice when a crash follows the submit", async () => {
    add(1);
    coordinator.failRecord.push("ledger down");
    await once();
    now += 2_000;
    await once();
    expect(coordinator.submitted).toHaveLength(2);
    expect(coordinator.items.size).toBe(1);
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_opened`]);
  });

  it("keeps a closed pull request's entry for 30 days, then drops it", async () => {
    add(1);
    add(2);
    const poller = intake();
    await poller.poll();
    prs.closed.set(1, false);
    await poller.poll();
    expect(trackedNumbers()).toEqual(["1", "2"]);
    now += 29 * 86_400_000;
    await poller.poll();
    expect(trackedNumbers()).toEqual(["1", "2"]);
    now += 2 * 86_400_000;
    await poller.poll();
    await poller.close();
    expect(trackedNumbers()).toEqual(["2"]);
  });

  for (const [name, sources] of [
    ["a synchronized-only config", [synced]],
    ["a pull request that predates the opened source", [opened, synced]],
  ] as const)
    it(`starts one run for a head pushed while the pull request was closed (${name})`, async () => {
      const p = add(1);
      prs.created.set(1, "2020-01-01T00:00:00Z");
      const poller = intake({ sources: [...sources] });
      await poller.poll();
      prs.closed.set(1, false);
      await poller.poll();
      push(p, "c");
      prs.closed.delete(1);
      now += 1_000;
      await poller.poll();
      await poller.poll();
      await poller.close();
      expect(coordinator.submitted).toHaveLength(1);
      expect(coordinator.submitted[0]).toMatchObject({
        source: { type: "github.pull_request_synchronized" },
        params: params("c"),
      });
      expect(outcomes()).toEqual([
        `${repo}#1 ignored not_newly_opened`,
        `${repo}#1 matched pull_request_synchronized`,
      ]);
    });

  it("keeps a pending dedupe key for its head when the base moves, and gives a new head its own", async () => {
    const cel = (expression: string, bindings: unknown) => {
      const b = (bindings as { pull_request: Record<string, string> }).pull_request;
      return expression === "pull_request.head_sha"
        ? { ok: true as const, value: b.head_sha }
        : { ok: true as const, value: b.base_sha };
    };
    const admission = { dedupe_key: "{{ pull_request.head_sha }}:{{ pull_request.base_sha }}" };
    const p = add(1);
    coordinator.failRecord.push("ledger down");
    await once({ admission, cel });
    p.base = { ...p.base, sha: sha("d") };
    now += 2_000;
    await once({ admission, cel });
    expect(coordinator.items.size).toBe(1);
    expect(new Set(coordinator.submitted.map((s) => s.dedupeKey)).size).toBe(1);
    push(p, "c");
    now += 2_000;
    await once({ admission, cel });
    expect(coordinator.items.size).toBe(2);
    expect(coordinator.submitted.at(-1)?.dedupeKey).toBe(`${sha("c")}:${sha("d")}`);
  });

  it("does not take a second head as opened when the first was accepted but its record failed", async () => {
    const p = add(1);
    coordinator.failRecord.push("ledger down");
    await once({ sources: [opened] });
    expect(coordinator.items.size).toBe(1);
    // A new head before the record is retried: an opened-only source is already spent.
    push(p, "c");
    now += 2_000;
    await once({ sources: [opened] });
    expect(coordinator.items.size).toBe(1);
    // With a synchronized source it is a later head of the one accepted.
    push(p, "d");
    now += 2_000;
    await once({ sources: [opened, synced] });
    expect(coordinator.items.size).toBe(2);
    expect(outcomes().at(-1)).toBe(`${repo}#1 matched pull_request_synchronized`);
  });

  it("lists a repository the verifier watches once per poll", async () => {
    add(1);
    const verified: number[] = [];
    const poller = createPoller({
      ...prs.connection,
      fetch: fetcher,
      repos: [repo],
      cursorPath: join(dir, "cursor.json"),
      now: () => now,
      source: { hasRun: async () => false, append: async () => [] },
      verify: async (target) => {
        verified.push(target.number);
        return { ok: true, value: { status: "skipped", reason: "already_verified", detail: "" } };
      },
      onError: (m) => errors.push(m),
      work: { coordinator, sources: [opened] },
    });
    await poller.poll();
    await poller.idle();
    await poller.close();
    expect(verified).toEqual([1]);
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_opened`]);
    expect(prs.conditions).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});

describe("pull request intake: baselines, bodies and cursors", () => {
  const old = "2026-11-01T00:00:00Z";

  it("takes a head under a synchronized-only config once a baseline exists", async () => {
    const p = add(1);
    const poller = intake({ sources: [synced] });
    await poller.poll();
    expect(outcomes()).toEqual([`${repo}#1 ignored not_newly_opened`]);
    push(p, "c");
    await poller.poll();
    await poller.close();
    expect(outcomes().at(-1)).toBe(`${repo}#1 matched pull_request_synchronized`);
    expect(coordinator.submitted).toHaveLength(1);
  });

  it("baselines a pull request an opened source's filter never matches", async () => {
    const p = add(1);
    const poller = intake({
      sources: [{ ...opened, filter: { repos: [repo], labels: ["never"] } }, synced],
    });
    await poller.poll();
    expect(outcomes()).toEqual([`${repo}#1 ignored label_missing`]);
    push(p, "c");
    await poller.poll();
    await poller.close();
    expect(outcomes().at(-1)).toBe(`${repo}#1 matched pull_request_synchronized`);
  });

  it("takes a pull request as opened only if created after the source was first seen", async () => {
    const p1 = add(1);
    prs.created.set(1, old);
    let poller = intake();
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([`${repo}#1 ignored not_newly_opened`]);
    add(2);
    prs.created.set(3, "2026-11-25T12:00:45Z"); // after the source began, before the restart
    add(3);
    now += 600_000;
    poller = intake(); // a fresh poller on the saved cursor
    await poller.poll();
    push(p1, "c");
    await poller.poll();
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([
      `${repo}#1 ignored not_newly_opened`,
      `${repo}#2 matched pull_request_opened`,
      `${repo}#3 matched pull_request_opened`,
      `${repo}#1 matched pull_request_synchronized`,
    ]);
    // Another restart re-fires nothing.
    await once();
    expect(coordinator.submitted).toHaveLength(3);
  });

  it("carries opened to synchronized across a restart", async () => {
    const p = add(1);
    await once();
    push(p, "c");
    await once();
    await once();
    expect(outcomes()).toEqual([
      `${repo}#1 matched pull_request_opened`,
      `${repo}#1 matched pull_request_synchronized`,
    ]);
  });

  it("lets the first matching opened source win", async () => {
    add(1);
    await once({
      sources: [opened, { ...opened, id: "pr_opened_b", workflow: "dev.other" }],
    });
    expect(coordinator.submitted).toHaveLength(1);
    expect(coordinator.submitted[0]?.workflow).toBe("dev.review");
    expect(coordinator.recorded[0]?.sourceId).toBe("pr_opened");
  });

  it("processes a deleted fork's head even with a factory/ ref", async () => {
    add(1, { head: { ref: "factory/run_1/implement", sha: sha("a"), repo: null } });
    await once();
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_opened`]);
    expect(coordinator.submitted[0]?.params).toMatchObject({ is_fork: true });
  });

  it("records a factory branch once per head, not per edit", async () => {
    const p = add(1, { head: { ref: "factory/run_1/implement", sha: sha("a") } });
    const poller = intake();
    await poller.poll();
    p.title = "Renamed";
    p.labels = ["x"];
    await poller.poll();
    expect(outcomes()).toEqual([`${repo}#1 ignored factory_branch`]);
    push(p, "c");
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([
      `${repo}#1 ignored factory_branch`,
      `${repo}#1 ignored factory_branch`,
    ]);
  });

  it("keeps the body out of every cursor, and sends it fresh", async () => {
    const big = "x".repeat(70_000);
    add(1, { body: big });
    await once();
    expect(coordinator.submitted[0]?.body).toBe(big);
    expect(cursorText()).not.toContain("x".repeat(100));
    const poller = createPoller({
      ...prs.connection,
      fetch: fetcher,
      repos: [repo],
      cursorPath: join(dir, "cursor.json"),
      now: () => now,
      source: { hasRun: async () => false, append: async () => [] },
      verify: async () => ({
        ok: true,
        value: { status: "skipped", reason: "already_verified", detail: "" },
      }),
      onError: (m) => errors.push(m),
      work: { coordinator: fakeCoordinator(), sources: [opened] },
    });
    await poller.poll();
    await poller.idle();
    await poller.close();
    const saved = cursorText("cursor.json");
    expect(saved).not.toContain("x".repeat(100));
    expect(JSON.parse(saved).repos[repo].pulls[1].head.pr).toBeUndefined();
  });

  it("does not submit a head that moved since the listing", async () => {
    const p = add(1);
    onDetail = () => {
      push(p, "c");
      onDetail = undefined;
    };
    const poller = intake();
    await poller.poll();
    expect(coordinator.submitted).toEqual([]);
    expect(outcomes()).toEqual([]);
    await poller.poll();
    await poller.close();
    expect(coordinator.submitted.map((s) => s.params?.head_sha)).toEqual([sha("c")]);
    expect(errors).toEqual([]);
  });

  it("keeps a taken head taken when recording the submit fails until the retries stop", async () => {
    const p = add(1);
    coordinator.failRecord.push("down", "down", "down");
    const poller = intake();
    for (let i = 0; i < 3; i++) {
      await poller.poll();
      now += 60_000;
    }
    expect(outcomes()).toEqual([]);
    push(p, "c");
    await poller.poll();
    await poller.close();
    expect(outcomes()).toEqual([`${repo}#1 matched pull_request_synchronized`]);
    expect(coordinator.items.size).toBe(2);
  });

  it("keeps its cursor through a partial listing and a 304", async () => {
    add(1);
    add(2);
    const poller = intake();
    await poller.poll();
    failListing = listings + 2; // the second page of the next walk
    await poller.poll();
    expect(errors.some((e) => e.includes("Could not list pull requests"))).toBe(true);
    expect(trackedNumbers()).toEqual(["1", "2"]);
    await poller.poll(); // 304s from the saved ETags
    await poller.close();
    expect(prs.conditions.at(-1)).not.toBeNull();
    expect(trackedNumbers()).toEqual(["1", "2"]);
    expect(outcomes()).toEqual([
      `${repo}#1 matched pull_request_opened`,
      `${repo}#2 matched pull_request_opened`,
    ]);
  });

  it("keeps the shared listing's cursor through a failed walk and a 304", async () => {
    add(1);
    add(2);
    const poller = createPoller({
      ...prs.connection,
      fetch: fetcher,
      repos: [repo],
      cursorPath: join(dir, "cursor.json"),
      now: () => now,
      source: { hasRun: async () => false, append: async () => [] },
      verify: async () => ({
        ok: true,
        value: { status: "skipped", reason: "already_verified", detail: "" },
      }),
      onError: (m) => errors.push(m),
      work: { coordinator, sources: [opened] },
    });
    await poller.poll();
    failListing = listings + 2;
    await poller.poll();
    await poller.poll();
    await poller.idle();
    await poller.close();
    expect(trackedNumbers("cursor.json")).toEqual(["1", "2"]);
    expect(outcomes()).toEqual([
      `${repo}#1 matched pull_request_opened`,
      `${repo}#2 matched pull_request_opened`,
    ]);
  });
});

describe("pull request source configuration", () => {
  it("compiles the new types, and leaves a plain github.pull_request verify-only", () => {
    const ok = compileWorkSources({
      sources: [
        opened,
        {
          ...synced,
          filter: { repo: "Acme/Widget", authors: ["Dev"], labels: ["x"], drafts: true },
        },
        { type: "github.pull_request", workflow: "verify.pull-request" },
      ],
      cel: false,
    });
    expect(
      ok.ok && ok.value.pulls.map((s) => [s.key, s.repos, s.authors, s.labels, s.drafts]),
    ).toEqual([
      ["pr_opened", [repo], [], [], false],
      ["pr_synced", [repo], ["dev"], ["x"], true],
    ]);
    const plain = compileWorkSources({
      sources: [{ type: "github.pull_request", workflow: "verify.pull-request" }],
      cel: false,
    });
    expect(plain.ok && plain.value).toEqual({ issues: [], pulls: [], cron: [] });
  });

  it("fails on unknown or malformed filters", () => {
    const bad = compileWorkSources({
      sources: [
        { ...opened, filter: { repos: [repo], team: "x" } },
        { ...opened, id: "b", filter: { repos: [repo], drafts: "yes" } },
        { ...opened, id: "c", filter: {} },
        { ...opened, id: "d", filter: { repos: [repo] }, admission: { requester_roles: ["none"] } },
      ],
      cel: false,
    });
    expect(!bad.ok && bad.error.map((e) => e.replace(/^source [^:]*: /, ""))).toEqual([
      "unknown filter fields (team)",
      "drafts must be true or false",
      "needs filter.repos (owner/name)",
      "requester_roles: none is only for a github.issue_opened source's own admission",
    ]);
    expect(() =>
      intake({ sources: [{ ...opened, filter: { repos: [repo], team: "x" } }] }),
    ).toThrow(/Invalid intake sources/);
  });

  it("validates against the factory schema", () => {
    for (const source of [opened, synced]) {
      expect(validateRef("factory.schema.json#/$defs/FactoryIntakeSource", source).ok).toBe(true);
    }
  });
});
