/**
 * The judge `factory up --agents` runs through its own model proxy: which models it may use, whose
 * token it spends with, and that its token works for the judgement only.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultHarnessModel } from "@agentrail/agent-stage";
import type { FactoryEvent } from "@agentrail/contracts";
import type { GateContext, GateOutcome } from "@agentrail/gates";
import { type CompiledWorkflow, compileFactory, type FactoryDocument } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentLoader } from "../src/agent-loader.ts";
import { embeddedJudge, embeddedJudgeCatalog, judgeSpend } from "../src/up-judge.ts";
import {
  type ModelProxy,
  type ModelProxyOptions,
  startModelProxy,
  workflowModels,
} from "../src/up-model-proxy.ts";

const CLAUDE = defaultHarnessModel("claude-code") as string;
const GPT = defaultHarnessModel("codex") as string;
const RUN = "r_1";
const PASS = { verdict: "pass", findings: [], confidence: 0.9 };

const doc = (file: string, kind: string, name: string, spec: unknown): FactoryDocument => ({
  file: `.factory/${file}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind,
    metadata: { name, ...(kind === "WorkflowTemplate" ? { version: 1 } : {}) },
    spec,
  },
});

const DOCUMENTS = [
  doc("factory", "Factory", "acme", {
    pools: { default: { providers: [{ type: "docker", isolation: "container" }] } },
    routing: [{ default: "default" }],
    defaults: { runner: "default", harness: "claude-code" },
  }),
  doc("runners/default", "Runner", "default", { verify_commands: { test: "true" } }),
  doc("workflows/implement", "WorkflowTemplate", "acme.implement", {
    artifacts: { change: { type: "git/change" } },
    stages: [
      {
        id: "implement",
        kind: "agent",
        agent: "implement",
        permissions: "workspace_write",
        outputs: ["change"],
      },
    ],
  }),
];

/** A judge gate over a change the factory's bot pushed. */
function gateFor(model: string): GateContext {
  return {
    gate: {
      name: "ai_review",
      spec: { kind: "llm_judge", rubric: "rubrics/code.md", model, enforcement: "advisory" },
      definitionDigest: "d".repeat(64),
      timeoutMs: 60_000,
    },
    change: {
      artifactHash: "a".repeat(64),
      repo: { slug: "acme/widgets", url: "https://example.invalid/acme/widgets.git" },
      base: { ref: "main", sha: "b".repeat(40) },
      head: { ref: "factory/r_1", sha: "c".repeat(40) },
      files: [{ path: "src/add.ts", status: "modified", added: 1, removed: 1, binary: false }],
      author: { login: "acme[bot]", kind: "bot" },
      labels: [],
    },
    reader: {
      patch: async () => "-a - b\n+a + b\n",
      readFile: async () => new TextEncoder().encode("Is it correct?\n"),
    },
    evidence: { put: async (e) => ({ hash: "e".repeat(64), kind: e.kind, label: e.label }) },
    signal: new AbortController().signal,
  };
}

let dir: string;
let proxy: ModelProxy | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-up-judge-"));
});
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A workflow whose one agent stage runs Claude Code, with one judge gate per `models` entry. */
async function workflowWith(
  models: (string | undefined)[],
  patch: Partial<CompiledWorkflow> = {},
): Promise<CompiledWorkflow> {
  const compiled = await compileFactory(DOCUMENTS, {
    loadAgent: agentLoader(join(dir, ".factory")),
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const base = compiled.value.get("acme.implement") as CompiledWorkflow;
  const gates = Object.fromEntries(
    models.map((model, i) => [
      `review_${i}`,
      {
        kind: "llm_judge",
        rubric: "rubrics/code.md",
        enforcement: "advisory",
        ...(model ? { model } : {}),
      } as never,
    ]),
  );
  return { ...base, gates, ...patch };
}

/** A fake provider: answers every judgement with a pass, and keeps what it was asked. */
function provider() {
  const calls: { url: string; model: string; key: string | null }[] = [];
  const answer = async (input: unknown, init?: RequestInit) => {
    const request = new Request(input as Request, init);
    const { model } = (await request.json()) as { model: string };
    const anthropic = request.headers.get("x-api-key");
    calls.push({
      url: request.url,
      model,
      key: anthropic ?? request.headers.get("authorization"),
    });
    return Response.json(
      anthropic
        ? {
            content: [{ type: "tool_use", name: "submit_judgement", input: PASS }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }
        : {
            choices: [{ message: { content: JSON.stringify(PASS) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
    );
  };
  return { calls, fetch: answer as unknown as typeof fetch };
}

async function start(options: Partial<ModelProxyOptions>) {
  proxy = await startModelProxy({ env: { OPENAI_API_KEY: "test-token-openai" }, ...options });
  return proxy;
}

const ids = (catalog: readonly { vendor: string; model: string }[]) =>
  catalog.map((e) => `${e.vendor}/${e.model}`);

describe("the models the coordinator's own judge may use", () => {
  const both = { providers: ["anthropic", "openai"] as ModelProxy["providers"], prices: {} };

  it("offers each vendor's built-in default, one the agents don't use first", async () => {
    expect(ids(embeddedJudgeCatalog(both)(await workflowWith([undefined])))).toEqual([GPT, CLAUDE]);
  });

  it("offers only vendors the proxy has a key for and the judge can call", async () => {
    const workflow = await workflowWith(["anthropic/claude-x", "ollama/qwen"]);
    const catalog = embeddedJudgeCatalog({ ...both, providers: ["openai", "ollama"] });
    expect(ids(catalog(workflow))).toEqual([GPT]);
  });

  it("puts exact price-table models before the default, with their price", async () => {
    const catalog = embeddedJudgeCatalog({
      ...both,
      prices: {
        "openai/priced": { inputPerMTok: 1, outputPerMTok: 2 },
        "openai/gpt-*": { inputPerMTok: 3, outputPerMTok: 4 },
        "bare-model": { inputPerMTok: 5, outputPerMTok: 6 },
      },
    })(await workflowWith(["openai/*"]));
    expect(ids(catalog)).toEqual(["openai/priced", GPT, CLAUDE]);
    expect(catalog[0]?.price).toEqual({ inputUsdPerMTok: 1, outputUsdPerMTok: 2 });
    // The default's price comes from the wildcard, as the proxy charges it.
    expect(catalog[1]?.price).toEqual({ inputUsdPerMTok: 3, outputUsdPerMTok: 4 });
  });

  it("gives a gate the model it names, without lending it to a wildcard gate", async () => {
    const named = "openai/nvidia/nemotron-3";
    const catalog = embeddedJudgeCatalog(both);
    expect(workflowModels(await workflowWith([named]), catalog)).toEqual([CLAUDE, named]);
    expect(workflowModels(await workflowWith([named, "openai/*"]), catalog)).toEqual([
      CLAUDE,
      named,
      GPT,
    ]);
  });

  it("doesn't lend a named model to a narrow wildcard the default doesn't match", async () => {
    const named = "openai/other-model-mini";
    const workflow = await workflowWith([named, "openai/other-model-*"]);
    const catalog = embeddedJudgeCatalog(both);
    expect(ids(catalog(workflow, named))).toContain(named);
    expect(ids(catalog(workflow, "openai/other-model-*"))).not.toContain(named);
    const running = await start({ fetch: provider().fetch });
    const judge = embeddedJudge(
      running,
      {
        runConfig: async () => ({ limits: {}, workflow }),
        judgeCatalog: embeddedJudgeCatalog(running),
      },
      RUN,
    );
    expect(await judge.evaluate(gateFor(named))).toMatchObject({ judge: { model: named } });
    expect(await judge.evaluate(gateFor("openai/other-model-*"))).toMatchObject({
      result: "error",
      summary: expect.stringContaining("no judge model matches"),
    });
  });

  it("passes over a default the team policy doesn't allow", async () => {
    const workflow = await workflowWith(["openai/*"], {
      policy: { allow: { providers: ["anthropic"] } } as never,
    });
    expect(ids(embeddedJudgeCatalog(both)(workflow))).toEqual([CLAUDE]);
  });
});

describe("a judgement through the coordinator's own proxy", () => {
  const judgeOf = async (running: ModelProxy, workflow: CompiledWorkflow) => {
    const source = {
      runConfig: async () => ({ limits: { max_tokens: 100_000 }, workflow }),
      judgeCatalog: embeddedJudgeCatalog(running),
    };
    return { source, judge: embeddedJudge(running, source, RUN) };
  };

  it("spends from the run, with the run's one token and never the vendor key", async () => {
    const upstream = provider();
    const running = await start({ fetch: upstream.fetch });
    const { judge } = await judgeOf(running, await workflowWith(["openai/*"]));
    expect(await judge.evaluate(gateFor("openai/*"))).toMatchObject({
      result: "pass",
      judge: { model: GPT },
    });
    expect(upstream.calls).toEqual([
      {
        url: "https://api.openai.com/v1/chat/completions",
        model: GPT.slice("openai/".length),
        key: "Bearer test-token-openai",
      },
    ]);
    expect(running.registry.summary(RUN)).toMatchObject({ requests: 1, refusals: 0 });
    expect(running.tokens.live()).toEqual([RUN]);
  });

  it("works with an Anthropic key alone", async () => {
    const upstream = provider();
    const running = await start({
      env: { ANTHROPIC_API_KEY: "test-token-anthropic" },
      fetch: upstream.fetch,
    });
    const { judge } = await judgeOf(running, await workflowWith(["anthropic/*"]));
    expect(await judge.evaluate(gateFor("anthropic/*"))).toMatchObject({
      result: "pass",
      judge: { model: CLAUDE },
    });
    expect(upstream.calls).toHaveLength(1);
  });

  it("says which keys there are when no model matches, and calls nothing", async () => {
    const upstream = provider();
    const running = await start({ fetch: upstream.fetch });
    const { judge } = await judgeOf(running, await workflowWith(["anthropic/*"]));
    expect(await judge.evaluate(gateFor("anthropic/*"))).toMatchObject({
      result: "error",
      summary: 'no judge model matches "anthropic/*"; the model proxy has keys for: openai',
    });
    expect(upstream.calls).toEqual([]);
  });

  it("with lease tokens, gives each judgement its own and revokes it after", async () => {
    const upstream = provider();
    const running = await start({
      fetch: upstream.fetch,
      leaseFile: join(dir, "leases.json"),
      // No worker holds a lease, and none may enter the credential lane.
      live: async () => false,
    });
    running.useCredentialLane?.(async () => undefined as never);
    const { judge, source } = await judgeOf(running, await workflowWith(["openai/*"]));
    const gate = () => judge.evaluate(gateFor("openai/*"));
    expect(await gate()).toMatchObject({ result: "pass" });
    expect(await gate()).toMatchObject({ result: "pass" });
    expect(running.registry.summary(RUN)).toMatchObject({ requests: 2, refusals: 0 });
    expect(running.registry.liveLeases()).toEqual([]);

    let kept = "";
    await running.withJudgeToken(source, RUN, async (token) => {
      kept = token;
      expect(await running.registry.lookup(token)).toMatchObject({ ok: true });
    });
    expect(await running.registry.lookup(kept)).toMatchObject({ ok: false });
    // A worker's lease of the same run is still minted beside the judge's, and still checked.
    const at = Date.now() + 60_000;
    const worker = await running
      .leaseTokens(source)
      .mint({ id: "mt:w", runId: RUN, leaseId: "w", expiresAt: at, cap: at });
    if (!worker.ok) throw new Error(worker.error.message);
    const refused = await fetch(`${running.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker.value.token}` },
      body: JSON.stringify({ model: "gpt-6.2", messages: [] }),
    });
    expect(refused.ok).toBe(false);
    expect(upstream.calls).toHaveLength(2);
  });

  it("after a crash, its leftover token isn't taken back and doesn't hold the port", async () => {
    const leaseFile = join(dir, "leases.json");
    const options = { fetch: provider().fetch, leaseFile, live: async () => false };
    const running = await start(options);
    const { source } = await judgeOf(running, await workflowWith(["openai/*"]));
    let crashed = "";
    await running.withJudgeToken(source, RUN, async () => {
      crashed = readFileSync(leaseFile, "utf8");
    });
    expect(JSON.parse(crashed).leases).toHaveLength(1);
    // The ledger as a crash mid-judgement leaves it, while something else has the port.
    const copy = join(dir, "crashed.json");
    writeFileSync(copy, crashed);
    const after = await startModelProxy({
      env: { OPENAI_API_KEY: "test-token-openai" },
      ...options,
      leaseFile: copy,
    });
    try {
      expect(after.url).not.toBe(running.url);
      expect(after.registry.liveLeases()).toEqual([]);
    } finally {
      await after.close();
    }
  });

  it("reports a run that has ended as an error, not a throw", async () => {
    const running = await start({ fetch: provider().fetch });
    const { judge, source } = await judgeOf(running, await workflowWith(["openai/*"]));
    await running.withJudgeToken(source, RUN, async () => {});
    running.tokens.revokeEnded(new Set());
    expect(await judge.evaluate(gateFor("openai/*"))).toMatchObject({
      result: "error",
      detail: expect.stringContaining("has ended"),
    });
  });
});

describe("the judge's spend after a solo-mode restart", () => {
  const prices = { "openai/gpt-*": { inputPerMTok: 1000, outputPerMTok: 2000 } };
  const recorded = (outcome: GateOutcome, over: Record<string, unknown> = {}) =>
    ({
      type: "gate.result_recorded",
      payload: { kind: "llm_judge", cached: false, ...outcome, ...over },
    }) as unknown as FactoryEvent;

  it("counts judgements that called the model, by tokens and wildcard price", () => {
    const outcome = {
      result: "pass",
      summary: "",
      metrics: { input_tokens: 10, output_tokens: 5 },
      judge: { model: GPT },
    } as GateOutcome;
    const events = [
      recorded(outcome),
      recorded(outcome, { cached: true }),
      recorded(outcome, { kind: "command" }),
      recorded(outcome, { metrics: undefined }),
      { type: "gate.pass_completed", payload: {} } as unknown as FactoryEvent,
    ];
    const spent = judgeSpend(events, prices);
    expect(spent.tokens).toBe(15);
    expect(spent.usd).toBeCloseTo(0.02, 9);
    expect(judgeSpend(events)).toEqual({ usd: 0, tokens: 15 });
  });

  it("still counts against the run's caps", async () => {
    const workflow = await workflowWith(["openai/*"]);
    const events: FactoryEvent[] = [];
    const limits = { max_tokens: 100_000, max_cost_usd: 50 };
    const boot = async () => {
      const running = await start({
        fetch: provider().fetch,
        prices,
        spentBy: async () => judgeSpend(events, prices),
      });
      const source = {
        runConfig: async () => ({ limits, workflow }),
        judgeCatalog: embeddedJudgeCatalog(running),
      };
      return { running, judge: embeddedJudge(running, source, RUN) };
    };
    const first = await boot();
    events.push(recorded(await first.judge.evaluate(gateFor("openai/*"))));
    expect(first.running.registry.maxTokens(RUN)).toBe(100_000);
    await first.running.close();

    const second = await boot();
    expect(await second.judge.evaluate(gateFor("openai/*"))).toMatchObject({ result: "pass" });
    expect(second.running.registry.maxTokens(RUN)).toBe(100_000 - 15);
    expect(second.running.registry.maxUsd(RUN)).toBeCloseTo(50 - 0.02, 9);
  });
});
