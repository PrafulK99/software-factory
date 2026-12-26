/**
 * `factory up --agents` end to end, on recorded data: a labelled issue becomes a run of the
 * factory's `dev.issue-to-pr` overlay and goes all the way to a merge, through the real engine,
 * scheduler, approvals, budgets, effectors, intake, review bridge, gate pass runner, blob store,
 * model proxy and server.
 *
 * Stand-ins, and only these: GitHub is `agent-forge.ts` (recorded REST and GraphQL shapes over a
 * real bare repository); the git proxy is the agent stage's fake (`git http-backend` behind
 * per-session URLs, pushes limited to the session's refs); Claude Code and Codex replay recorded
 * JSONL using the harness test kit, with scripts as the agent's edits. The verifier sandbox is a
 * fake whose `tests` command passes when the head's add() adds. Agents run on the local provider
 * or the SSH provider with the sandbox suite's sshd fixture.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HEADINGS } from "@agentrail/agent-stage";
import {
  API_ROUTES,
  type FactoryEvent,
  type LedgerResponse,
  type RunDetailResponse,
  type RunsResponse,
  validate,
} from "@agentrail/contracts";
import type { ExecResult, VerifierPass, VerifierProvider } from "@agentrail/gates";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeGitProxy, startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import {
  CLAUDE_DOCS,
  CLAUDE_SIMPLE,
  CODEX_SESSION,
  fakeHarness,
  git,
} from "../../agent-stage/test/support.ts";
import { startUp, type UpRuntime, type UpStarted } from "../src/up.ts";
import type { DomainPorts } from "../src/up-domains.ts";
import { DEFAULT_RUN_MAX_TOKENS, spendOf } from "../src/up-model-proxy.ts";
import { type AgentForge, agentForge } from "./agent-forge.ts";
import { sshFakeHarness, sshFixtureConfig, useSshFixture } from "./up-ssh-fixture.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const SLUG = "acme/widget";
const BOT = "acme-factory[bot]";
const OWNER = "tester";
const REVIEWER = "reviewer";

const FACTORY_YAML = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        admission: { on_rejected: notify_requester }
        workflow: acme.issue-to-pr
  pools:
    dev: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: dev }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "node --test" }
`;
// The built-in workflow with the gates a fake verifier can answer: static and the test command.
const WORKFLOW_YAML = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.issue-to-pr, version: 1 }
extends: dev.issue-to-pr@1
spec:
  stages:
    - { id: implement, gates: { remove: [secret_scan, fail_to_pass, required_checks, ai_review] } }
`;

// A domain pack's gate and effector (sre's, #384) behind an approval of the one artifact the
// runbook effector accepts. Their ports are fakes passed through AgentsRuntime.domains.
const DOMAIN_WORKFLOW_YAML = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.issue-to-pr, version: 1 }
spec:
  artifacts:
    mitigation_plan: { type: git/change }
  stages:
    - id: implement
      kind: agent
      permissions: workspace_write
      outputs: [mitigation_plan]
      gates: [dry_run]
    - { id: approve, kind: approval, policy: mitigation }
    - { id: act, kind: effect, effector: runbook.exec, input: mitigation_plan }
  gates:
    dry_run: { kind: builtin.runbook_dry_run, enforcement: hard_mandatory }
  approvals:
    mitigation:
      approvers: { resolver: requester }
      count: 1
      exclude: [agent]
      binds_to: mitigation_plan
      decisions: [approve, reject]
`;

const TRIAGE = JSON.stringify({
  class: "bugfix",
  risk: "medium",
  summary: "add() in src/math.js subtracts; make it add.",
});
const write = (file: string, text: string) =>
  `mkdir -p .factory-out && printf '%s' '${text.replaceAll("'", "'\\''")}' > .factory-out/${file}`;
const FIX = "sed -i.bak 's/a - b/a + b/' src/math.js && rm -f src/math.js.bak";
/** Attempt one leaves a note and the bug; the attempt after it (with feedback) fixes the bug. */
const FIX_SECOND_TIME = `if [ -f .attempt ]; then ${FIX} && rm .attempt; else echo one > .attempt && echo '// looked at it' >> src/math.js; fi`;

/** A verifier whose `tests` command passes when the head's add() adds. */
function fakeVerifier(bare: string): VerifierProvider & { runs: string[] } {
  const runs: string[] = [];
  const provider: VerifierProvider = async (change) => {
    const exec = async (rev: "base" | "head"): Promise<ExecResult> => {
      const sha = rev === "head" ? change.head.sha : change.base.sha;
      const source = await git(bare, ["show", `${sha}:src/math.js`]);
      const ok = source.includes("a + b");
      runs.push(`${rev}:${sha.slice(0, 7)}:${ok ? "pass" : "fail"}`);
      return {
        code: ok ? 0 : 1,
        reason: "exit",
        stdout: ok ? "ok 1 - add\n" : "not ok 1 - add(2, 3) should be 5, got -1\n",
        stderr: "",
        durationMs: 3,
      };
    };
    const pass: VerifierPass & { verifyCommands: Record<string, string> } = {
      verifyCommands: { test: "node --test" },
      exec: (rev) => exec(rev),
      readFile: async () => null,
      dispose: async () => {},
    };
    return pass;
  };
  return Object.assign(provider, { runs });
}

type Setup = {
  dir: string;
  forge: AgentForge;
  proxy: FakeGitProxy;
  verifier: ReturnType<typeof fakeVerifier>;
  harness: Record<"triage" | "plan" | "implement", Awaited<ReturnType<typeof fakeHarness>>>;
  started: UpStarted;
  warnings: string[];
  modelCalls: string[];
};

async function setup(
  dir: string,
  implement: string,
  options: {
    slowTriage?: boolean;
    workflowYaml?: string;
    /** The issue sources, in place of FACTORY_YAML's. */
    sources?: string;
    forge?: AgentForge;
    proxy?: FakeGitProxy;
    harness?: "claude-code" | "codex";
    ssh?: boolean;
    now?: () => number;
    /** Sets `defaults.limits.max_cost_usd` in factory.yaml. */
    maxCostUsd?: number;
    /** Written to `prices.json` in the checkout and passed as `--prices prices.json`. */
    prices?: string;
    /** More files on the base branch. */
    files?: Record<string, string>;
    /** More of the coordinator's environment. */
    env?: Record<string, string>;
    /** `AgentsRuntime.domains`: the domain packs' ports (#384). */
    domains?: DomainPorts;
    /** A read-only `review` stage: the shell the fake agent runs in its checkout. */
    review?: (forge: AgentForge) => string;
    /** Runs on the fake forge before the factory starts. */
    beforeStart?: (forge: AgentForge) => void;
  } = {},
): Promise<Setup> {
  const forge =
    options.forge ??
    (await agentForge({
      dir,
      slug: SLUG,
      bot: BOT,
      files: {
        "README.md": "# widget\n",
        "src/math.js": "export const add = (a, b) => a - b;\n",
        "test/math.test.js": "import { add } from '../src/math.js';\n",
        CODEOWNERS: `* @${REVIEWER}\n`,
        ...options.files,
      },
    }));
  forge.grant(OWNER, "write");
  options.beforeStart?.(forge);
  const proxy = options.proxy ?? (await startFakeGitProxy(forge.bare));
  const verifier = fakeVerifier(forge.bare);
  const kind = options.harness ?? "claude-code";
  const simple = kind === "codex" ? "codex/simple.jsonl" : "claude/simple.jsonl";
  const edit = kind === "codex" ? "codex/tools.jsonl" : "claude/edit_files.jsonl";
  const session = kind === "codex" ? CODEX_SESSION : CLAUDE_SIMPLE;
  const plans = {
    triage: {
      harness: kind,
      sessionId: session,
      // Slow enough to stop the factory in the middle of the attempt.
      ...(options.slowTriage ? { knobs: { FAKE_HARNESS_DELAY_MS: "2000" } } : {}),
      turns: [
        {
          prompt: HEADINGS.workItem,
          stdout: simple,
          run: write("triage.json", TRIAGE),
        },
      ],
    },
    plan: {
      harness: kind,
      sessionId: session,
      turns: [
        {
          prompt: HEADINGS.workItem,
          stdout: simple,
          run: write("spec.md", "# Plan\n\nMake add() in src/math.js add its arguments.\n"),
        },
      ],
    },
    implement: {
      harness: kind,
      sessionId: kind === "codex" ? CODEX_SESSION : CLAUDE_DOCS,
      turns: [
        { prompt: HEADINGS.workItem, stdout: edit, run: implement },
        { prompt: HEADINGS.feedback, stdout: edit, run: implement },
      ],
    },
  };
  const harness = {
    triage: await fakeHarness({ dir, ...plans.triage }),
    plan: await fakeHarness({ dir, ...plans.plan }),
    implement: await fakeHarness({ dir, ...plans.implement }),
  };
  const review =
    options.review === undefined
      ? undefined
      : await fakeHarness({
          dir,
          harness: kind,
          sessionId: session,
          turns: [{ prompt: HEADINGS.workItem, stdout: simple, run: options.review(forge) }],
        });
  const checkout = join(dir, "checkout");
  const pool = options.ssh
    ? `{ type: ssh, isolation: vm, config: ${JSON.stringify(sshFixtureConfig())} }`
    : "{ type: local, isolation: direct }";
  if (!options.forge)
    for (const [path, text] of Object.entries({
      "factory.yaml": FACTORY_YAML.replace(
        / {4}sources:\n[\s\S]*?(?= {2}pools:)/,
        (sources) => options.sources ?? sources,
      )
        .replace(
          "harness: claude-code",
          options.maxCostUsd === undefined
            ? `harness: ${kind}`
            : `harness: ${kind}, limits: { max_cost_usd: ${options.maxCostUsd} }`,
        )
        .replace("{ type: local, isolation: direct }", () => pool),
      "runners/default.yaml": RUNNER_YAML,
      "workflows/acme.yaml": options.workflowYaml ?? WORKFLOW_YAML,
    })) {
      await mkdir(dirname(join(checkout, ".factory", path)), { recursive: true });
      await writeFile(join(checkout, ".factory", path), text);
    }
  if (review) {
    await mkdir(join(checkout, ".factory/agents"), { recursive: true });
    await writeFile(
      join(checkout, ".factory/agents/review.md"),
      await readFile(new URL("../../../examples/agent-files/review.md", import.meta.url), "utf8"),
    );
  }
  if (options.prices !== undefined) await writeFile(join(checkout, "prices.json"), options.prices);
  const warnings: string[] = [];
  const modelCalls: string[] = [];
  const rt: UpRuntime = {
    serve: serveNode,
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd: checkout,
    out: () => {},
    err: (text) => warnings.push(text.trim()),
    stop: new Promise(() => {}),
    agents: {
      connection: forge.connection,
      bot: {
        login: BOT,
        principal: { kind: "bot", id: BOT, displayName: BOT },
        git: { name: BOT, email: "4242+acme-factory[bot]@users.noreply.github.com" },
      },
      env: {
        PATH: process.env.PATH,
        LANG: "C.UTF-8",
        ANTHROPIC_API_KEY: "test-token-anthropic",
        ANTHROPIC_UPSTREAM_URL: "https://anthropic.example.test",
        OPENAI_API_KEY: "test-token-openai",
        ...options.env,
      },
      gitProxy: proxy,
      gitCredential: async () => ({
        ok: true,
        value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
      }),
      modelFetch: Object.assign(
        async (input: string | Request | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.href === "https://api.openai.com/v1/chat/completions") {
            const { model } = JSON.parse(await new Response(init?.body).text());
            modelCalls.push(`${url.pathname} ${model}`);
            const content = JSON.stringify({ verdict: "pass", findings: [], confidence: 0.9 });
            return Response.json({
              choices: [{ message: { content } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            });
          }
          if (
            url.href !== "https://anthropic.example.test/v1/models" ||
            new Headers(init?.headers).get("x-api-key") !== "test-token-anthropic"
          )
            return new Response(null, { status: 400 });
          modelCalls.push(url.pathname);
          return Response.json({ fixture: "ssh-model" });
        },
        { preconnect: () => {} },
      ),
      harnesses: (request) => {
        if (review && request.stage.id === "review") return { [kind]: review.factory };
        const stage = request.stage.id as keyof typeof plans;
        if (!plans[stage]) return {};
        return { [kind]: options.ssh ? sshFakeHarness(plans[stage]) : harness[stage].factory };
      },
      cloneUrl: () => forge.bare,
      verifier: { provider: verifier, isolation: "local" },
      intervalMs: 3_600_000,
      pollMs: 25,
      ...(options.now ? { now: options.now } : {}),
      // After the merge: look often, and don't wait for CI this forge doesn't have.
      observeMs: 25,
      liveGraceMs: 0,
      ...(options.domains ? { domains: options.domains } : {}),
    },
  };
  const result = await startUp(
    {
      port: 0,
      stateDir: join(checkout, ".factory-local"),
      webDir: undefined,
      demo: false,
      agents: true,
      devUnsafeLocalSandbox: !options.ssh,
      owner: OWNER,
      ...(options.prices === undefined ? {} : { prices: "prices.json" }),
    },
    rt,
  );
  if (!result.ok) {
    if (!options.proxy) await proxy.stop();
    throw new Error(result.message);
  }
  return { dir, forge, proxy, verifier, harness, started: result.started, warnings, modelCalls };
}

async function api<T>(s: Setup, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${s.started.url}${path}`, init);
  const body = await response.json();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`);
  return body as T;
}

async function detail(s: Setup, runId: string) {
  return api<RunDetailResponse>(s, API_ROUTES.run.replace(":id", runId));
}

/** Polls the run until `ready` holds (the scheduler runs in the background). */
async function until(
  s: Setup,
  runId: string,
  ready: (d: RunDetailResponse) => boolean,
  what: string,
  ms = 90_000,
): Promise<RunDetailResponse> {
  const deadline = Date.now() + ms;
  let last: RunDetailResponse | undefined;
  while (Date.now() < deadline) {
    await s.started.source.sync();
    last = await detail(s, runId).catch(() => undefined);
    if (last && ready(last)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `run ${runId} never reached ${what}: status ${last?.run.status}; last events ${JSON.stringify(
      last?.events
        .slice(-6)
        .map((e) => [
          e.type,
          (e.payload as { to?: string; reason?: string }).to ??
            (e.payload as { reason?: string }).reason,
        ]),
    )}; warnings ${JSON.stringify(s.warnings.slice(-8))}`,
  );
}

const openApproval = (d: RunDetailResponse, policy: string) =>
  d.approvals?.find((a) => a.policy === policy && a.status === "open");

async function labelAndStart(s: Setup): Promise<string> {
  s.forge.issue({
    title: "add() subtracts instead of adding",
    body: "Calling add(2, 3) returns -1. It should return 5.",
    label: "factory",
    actor: OWNER,
  });
  await s.started.agents?.pollOnce();
  await s.started.source.sync();
  const runs = await api<RunsResponse>(s, API_ROUTES.runs);
  if (runs.length !== 1)
    throw new Error(
      `no run: ${JSON.stringify({ warnings: s.warnings, events: (await allEvents(s)).map((e) => e.payload), requests: s.forge.requests.map((r) => `${r.method} ${r.path}`) })}`,
    );
  return runs[0]?.id as string;
}

async function approvePlan(s: Setup, runId: string) {
  const d = await until(
    s,
    runId,
    (x) => openApproval(x, "plan_review") !== undefined,
    "the plan review",
  );
  const plan = openApproval(d, "plan_review");
  expect(plan?.viewer.canDecide).toBe(true);
  const response = await fetch(`${s.started.url}${API_ROUTES.runActions.replace(":id", runId)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: s.started.url,
      "idempotency-key": "approve-plan-1",
    },
    body: JSON.stringify({
      kind: "decide",
      approvalId: plan?.approvalId,
      decision: "approve",
      bindsTo: plan?.bindsTo,
    }),
  });
  expect(response.status).toBe(202);
}

async function reviewAndMerge(s: Setup, runId: string) {
  const d = await until(
    s,
    runId,
    (x) => openApproval(x, "review") !== undefined,
    "the change review",
  );
  const review = openApproval(d, "review");
  expect(review?.quorum[0]?.eligible).toEqual([{ kind: "user", id: REVIEWER }]);
  // The owner asked for the work, so separation of duties keeps them off the review.
  expect(review?.viewer.canDecide).toBe(false);
  const pull = s.forge.pulls[0];
  expect(pull).toMatchObject({
    draft: true,
    author: BOT,
    base: "main",
    head: `factory/${runId}/implement`,
  });
  expect(pull?.body).toContain("Closes #1");
  // A review on another commit doesn't count; one on the bound head does.
  s.forge.review(pull?.number as number, REVIEWER, "APPROVED", s.forge.baseSha);
  s.forge.review(pull?.number as number, REVIEWER, "APPROVED");
  await s.started.agents?.pollOnce();
  return until(s, runId, (x) => x.run.status === "succeeded", "succeeded");
}

async function allEvents(s: Setup): Promise<FactoryEvent[]> {
  await s.started.source.sync();
  const out: FactoryEvent[] = [];
  let after: FactoryEvent["id"] | undefined;
  for (;;) {
    const page = await s.started.source.events({ limit: 500, ...(after ? { after } : {}) });
    if (!page.ok) throw new Error(page.error);
    out.push(...page.events);
    if (page.events.length < 500) return out;
    after = page.events.at(-1)?.id;
  }
}

describe("factory up --agents: an issue to a merged pull request", () => {
  let dir: string;
  let s: Setup | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sf-p1-32-e2e-"));
  });
  afterEach(async () => {
    await s?.started.close();
    await s?.proxy.stop();
    s = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it("issues the pinned workflow's model grant and writes proxy decisions to the factory log", async () => {
    const workflowYaml = `${WORKFLOW_YAML}    - { id: plan, model: anthropic/plan-model }\n`;
    s = await setup(dir, FIX, { workflowYaml });
    const runId = await labelAndStart(s);
    await until(s, runId, (d) => !!openApproval(d, "plan_review"), "the plan review");
    const proxy = s.started.agents?.modelProxy;
    if (!proxy) throw new Error("Missing model proxy");
    const token = await proxy.tokens.tokenFor(runId, {});
    expect(await proxy.registry.lookup(token)).toMatchObject({
      ok: true,
      grant: {
        providers: ["anthropic"],
        models: ["anthropic/claude-sonnet-5-5", "anthropic/plan-model"],
      },
    });
    const control = await fetch(`${proxy.url}/anthropic/v1/models`, {
      headers: { "x-api-key": token },
    });
    expect(control.status).toBe(200);
    await control.json();
    expect(
      s.warnings.some(
        (line) =>
          line.includes(runId) && line.includes('"reason":"ok"') && line.includes('"usage":'),
      ),
    ).toBe(true);
    const res = await fetch(`${proxy.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token },
      body: JSON.stringify({ model: "fixture-unlisted" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toBeDefined();
    expect(proxy.registry.summary(runId)).toMatchObject({ requests: 0, refusals: 1 });
    expect(
      s.warnings.some(
        (line) =>
          line.includes(runId) &&
          line.includes("fixture-unlisted") &&
          line.includes("refused_model"),
      ),
    ).toBe(true);
  }, 120_000);

  describe("with an llm_judge gate", () => {
    const judged = {
      workflowYaml: WORKFLOW_YAML.replace(", ai_review]", "]"),
      files: { ".factory/rubrics/code.md": "Does the change do what the work item asks?\n" },
    };
    const verdict = async (options: Parameters<typeof setup>[2]) => {
      s = await setup(dir, FIX, { ...judged, ...options });
      const runId = await labelAndStart(s);
      await approvePlan(s, runId);
      const d = await until(s, runId, (x) => !!openApproval(x, "review"), "the change review");
      const recorded = d.events.find(
        (e) =>
          e.type === "gate.result_recorded" && (e.payload as { gate: string }).gate === "ai_review",
      );
      return { payload: recorded?.payload, modelCalls: s.modelCalls };
    };

    it("runs it through the embedded model proxy, with only the provider's key set", async () => {
      const { payload, modelCalls } = await verdict({});
      expect(payload).toMatchObject({ result: "pass", judge: { model: "openai/gpt-6.2" } });
      expect(modelCalls).toEqual(["/v1/chat/completions gpt-6.2"]);
    }, 120_000);

    it("still counts the judge's spend against the run's caps after a restart", async () => {
      const { payload } = await verdict({});
      expect(payload).toMatchObject({ cached: false, judge: { model: "openai/gpt-6.2" } });
      const runId = (payload as { runId: string }).runId;
      if (!s) throw new Error("Missing setup");
      await s.started.close();
      const { forge, proxy } = s;
      s = await setup(dir, FIX, {
        ...judged,
        forge,
        proxy,
        prices: JSON.stringify({ "openai/*": { inputPerMTok: 1000, outputPerMTok: 2000 } }),
      });
      const agents = s.started.agents;
      if (!agents) throw new Error("Missing agents");
      const usage = spendOf((await agents.engine.view(runId))?.usage ?? []);
      await agents.modelProxy.tokens.tokenFor(runId, { max_cost_usd: 5 });
      // The judgement's 10 input and 5 output tokens are in the gate result, not in the usage.
      const { registry } = agents.modelProxy;
      expect(registry.maxTokens(runId)).toBe(DEFAULT_RUN_MAX_TOKENS - usage.tokens - 15);
      expect(registry.maxUsd(runId)).toBeCloseTo(5 - usage.usd - 0.02, 9);
    }, 180_000);

    it("uses the judge FACTORY_JUDGE_* names instead, when they are set", async () => {
      const { payload, modelCalls } = await verdict({
        env: {
          // Nothing listens there: reaching for it at all shows which judge was used.
          FACTORY_JUDGE_PROXY_URL: "http://127.0.0.1:9",
          FACTORY_JUDGE_PROXY_TOKEN: "test-token-judge",
          FACTORY_JUDGE_CATALOG: '[{"vendor":"openai","model":"reviewer"}]',
        },
      });
      expect(payload).toMatchObject({ judge: { model: "openai/reviewer" } });
      expect((payload as { result: string }).result).not.toBe("pass");
      expect(modelCalls).toEqual([]);
    }, 120_000);
  });

  for (const scenario of ["approved", "pushed", "dismissed"]) {
    const movesHead = scenario === "pushed";
    it(scenario === "dismissed"
      ? "reopens review when GitHub dismisses the satisfied vote while CI is pending"
      : movesHead
        ? "refuses a head pushed while approved CI is pending"
        : "merges the approved head when required CI passes", async () => {
      let clockOffset = 0;
      s = await setup(dir, FIX, { now: () => Date.now() + clockOffset });
      s.forge.requireCheck("CI passed");
      const runId = await labelAndStart(s);
      await approvePlan(s, runId);
      await until(s, runId, (d) => !!openApproval(d, "review"), "the change review");
      const pull = s.forge.pulls[0];
      if (!pull) throw new Error("Missing pull request");
      const headSha = s.forge.headOf(pull);
      s.forge.review(pull.number, REVIEWER, "APPROVED");
      await s.started.agents?.pollOnce();

      const waiting = await until(
        s,
        runId,
        (d) =>
          d.events.some(
            (e) =>
              e.type === "effect.failed" &&
              e.payload.effect === "github.merge_pull_request" &&
              e.payload.error.code === "checks_pending" &&
              e.payload.retryable,
          ),
        "the required-check wait",
      );
      expect(waiting.run.status).toBe("applying");
      expect(pull.autoMerge).toBeUndefined();
      expect(s.forge.refSha("refs/heads/main")).toBe(s.forge.baseSha);

      if (movesHead) {
        const tree = await git(s.forge.bare, ["rev-parse", `${headSha}^{tree}`]);
        const newHead = await git(s.forge.bare, [
          "-c",
          "user.name=Writer",
          "-c",
          "user.email=writer@example.test",
          "commit-tree",
          tree,
          "-p",
          headSha,
          "-m",
          "Follow-up push",
        ]);
        await git(s.forge.bare, ["update-ref", `refs/heads/${pull.head}`, newHead, headSha]);
        s.forge.passRequiredCheck(newHead);
      } else {
        if (scenario === "dismissed") s.forge.dismissReview(pull.number, REVIEWER);
        s.forge.passRequiredCheck(headSha);
      }
      clockOffset += 60_000;

      if (scenario === "dismissed") {
        const reopened = await until(
          s,
          runId,
          (d) => !!openApproval(d, "review") || ["succeeded", "failed"].includes(d.run.status),
          "a fresh review round",
        );
        expect(pull.merged).toBe(false);
        expect(s.forge.refSha("refs/heads/main")).toBe(s.forge.baseSha);
        expect(
          s.forge.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/merge")),
        ).toHaveLength(1);
        expect(openApproval(reopened, "review")?.stage.attempt).toBe(2);
        s.forge.review(pull.number, REVIEWER, "APPROVED");
        await s.started.agents?.pollOnce();
      }
      const expected = movesHead ? "failed" : "succeeded";
      const done = await until(s, runId, (d) => d.run.status === expected, expected);
      const puts = s.forge.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/merge"));
      expect(puts.map((r) => r.body)).toEqual(
        Array(movesHead ? 1 : 2).fill({ sha: headSha, merge_method: "squash" }),
      );
      if (movesHead) {
        expect(pull.merged).toBe(false);
        expect(s.forge.refSha("refs/heads/main")).toBe(s.forge.baseSha);
        expect(done.events.findLast((e) => e.type === "effect.failed")?.payload).toMatchObject({
          effect: "github.merge_pull_request",
          error: { code: "head_moved" },
          retryable: false,
        });
      } else {
        expect(s.forge.refSha("refs/heads/main")).toBe(headSha);
        expect(
          done.events.find(
            (e) =>
              e.type === "effect.succeeded" && e.payload.effect === "github.merge_pull_request",
          )?.payload,
        ).toMatchObject({
          result: { status: "merged", headSha, mergeSha: headSha },
        });
      }
    }, 120_000);
  }

  it("loads --prices into the model proxy, and warns at startup when a capped model has no price", async () => {
    s = await setup(dir, FIX, {
      maxCostUsd: 5,
      // The built-in template's stages name no model, so a "*" fallback prices them.
      prices: JSON.stringify({
        "anthropic/claude-sonnet-*": { inputPerMTok: 3, outputPerMTok: 15 },
        "*": { inputPerMTok: 15, outputPerMTok: 75 },
      }),
    });
    expect(s.started.agents?.modelProxy.prices["anthropic/claude-sonnet-*"]).toMatchObject({
      inputPerMTok: 3,
      outputPerMTok: 15,
    });
    expect(s.warnings.filter((w) => w.includes("Dollar budgets cannot be enforced"))).toEqual([]);
    // A fresh install has no history: the estimate prices the stages from the same table.
    const cold = await s.started.agents?.coordinator.estimate({
      source: { type: "factory.web", deliveryId: "d_estimate" },
      title: "add() subtracts instead of adding",
      requester: { kind: "user", id: OWNER },
      repo: SLUG,
      dedupeKey: "estimate",
    });
    expect(cold?.ok).toBe(true);
    if (cold?.ok) {
      expect(cold.value.basis.kind).toBe("prices");
      expect(cold.value.usd.expected).toBeGreaterThan(0);
    }
    await s.started.close();
    await s.proxy.stop();
    s = undefined;

    const unpriced = await mkdtemp(join(tmpdir(), "sf-p1-32-e2e-"));
    try {
      s = await setup(unpriced, FIX, { maxCostUsd: 5 });
      expect(
        s.warnings.some(
          (w) =>
            w.includes("max_cost_usd is set on") && w.includes("no --prices file was supplied"),
        ),
        JSON.stringify(s.warnings),
      ).toBe(true);
    } finally {
      await s?.started.close();
      await s?.proxy.stop();
      s = undefined;
      await rm(unpriced, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses to start with an invalid --prices file", async () => {
    await expect(setup(dir, FIX, { prices: "{ not json" })).rejects.toThrow(
      /--prices prices\.json/,
    );
  }, 120_000);

  it("starts a run for a non-collaborator's new issue, and none for the backlog", async () => {
    s = await setup(dir, FIX, {
      sources: `    sources:
      - id: community
        type: github.issue_opened
        filter: { repos: [${SLUG}] }
        admission: { requester_roles: [none] }
        workflow: acme.issue-to-pr
`,
    });
    const { forge } = s;
    const text = { title: "add() subtracts", body: "add(2, 3) is -1." };
    forge.issue({ ...text, author: "stranger" });
    await s.started.agents?.pollOnce();
    expect(await api<RunsResponse>(s, API_ROUTES.runs)).toEqual([]);

    const fresh = forge.issue({ ...text, author: "stranger", createdAt: Date.now() + 1000 });
    await s.started.agents?.pollOnce();
    const runs = await api<RunsResponse>(s, API_ROUTES.runs);
    expect(runs).toHaveLength(1);
    const created = (await allEvents(s)).find((e) => e.type === "work_item.created");
    expect(created?.payload).toMatchObject({
      workItem: {
        source: { type: "github.issue_opened", externalId: `${SLUG}#${fresh.number}` },
        requester: { kind: "user", id: "stranger" },
      },
    });
  }, 120_000);

  it("triage, plan approved over HTTP, implement, gates, draft PR, GitHub review, merge", async () => {
    s = await setup(dir, FIX);
    const runId = await labelAndStart(s);
    // Someone without write access labels an issue: no run, and the bot says why on the issue.
    const stranger = s.forge.issue({
      title: "Please add multiply()",
      body: "It would be handy.",
      label: "factory",
      actor: "stranger",
    });
    await s.started.agents?.pollOnce();
    expect(await api<RunsResponse>(s, API_ROUTES.runs)).toHaveLength(1);
    const notice = s.forge.comments.get(stranger.number) ?? [];
    expect(notice).toHaveLength(1);
    expect(notice[0]?.body).toMatch(
      /^<!-- factory:effect intake:issue\.[a-f0-9]+ -->\n\n.*write access/s,
    );
    await approvePlan(s, runId);
    const done = await reviewAndMerge(s, runId);

    const status = s.forge.comments.get(1) ?? [];
    expect(status).toHaveLength(1);
    expect(status[0]?.body).toContain("The change was merged in [pull request #");
    const writes = s.forge.requests.filter(
      (r) =>
        (r.method === "POST" && r.path.endsWith("/issues/1/comments")) ||
        (r.method === "PATCH" && r.path.endsWith(`/issues/comments/${status[0]?.id}`)),
    );
    expect(writes.map((r) => r.method)).toEqual(["POST", "PATCH", "PATCH", "PATCH"]);
    const bodies = writes.map((r) => (r.body as { body: string }).body);
    expect(bodies[0]).toContain("bugfix with medium risk");
    expect(bodies[1]).toContain("plan is ready and waiting for approval");
    expect(bodies[2]).toContain(
      `[pull request #${s.forge.pulls[0]?.number}](<https://github.example/`,
    );
    expect(bodies.every((body) => !/localhost|127\.0\.0\.1/.test(body))).toBe(true);

    // The stages ran in order, each once.
    const started = done.events
      .filter((e) => e.type === "stage.started")
      .map((e) => (e.payload as { stage: { id: string; attempt: number } }).stage);
    expect(started.map((x) => `${x.id}#${x.attempt}`)).toEqual([
      "triage#1",
      "plan#1",
      "plan_review#1",
      "implement#1",
      "open_pr#1",
      "review#1",
      "mark_ready#1",
      "merge#1",
      "verify_live#1",
    ]);
    // Risk from triage, the plan approved in the web app, the change approved on GitHub.
    expect(done.events.find((e) => e.type === "run.risk_classified")?.payload).toMatchObject({
      tier: "medium",
    });
    const decided = done.events.filter((e) => e.type === "approval.decided").map((e) => e.payload);
    expect(decided).toHaveLength(2);
    // The plan was approved in the web app; the change, as a GitHub review on the bound head.
    expect(decided[0]).toMatchObject({ decision: "approve", channel: "web" });
    expect(decided[1]).toMatchObject({ decision: "approve", channel: "github_review" });
    expect(
      done.events.find(
        (e) => e.type === "approval.decided" && e.actor.kind === "user" && e.actor.id === REVIEWER,
      ),
    ).toBeDefined();

    // The change was pushed through the git proxy to the run's own ref, then merged by the bot.
    const change = done.artifacts?.find((a) => a.type === "git/change");
    expect(change?.git?.ref).toBe(`refs/heads/factory/${runId}/implement`);
    expect(s.forge.refSha(`refs/heads/factory/${runId}/implement`)).toBe(change?.git?.headSha);
    expect(s.forge.refSha("refs/heads/main")).toBe(change?.git?.headSha);
    expect(await git(s.forge.bare, ["show", "main:src/math.js"])).toContain("a + b");
    expect(s.forge.pulls[0]?.merged).toBe(true);
    expect(s.proxy.opened.map((o) => o.pushRefs)).toContainEqual([
      `refs/heads/factory/${runId}/implement`,
    ]);

    // One gate pass, satisfied, published as the check run on the PR's head; then the live pass
    // on the merge commit, read back from GitHub (no CI here beyond the factory's own check).
    const passes = done.events.filter((e) => e.type === "gate.pass_completed");
    expect(passes.map((e) => (e.payload as { outcome: string }).outcome)).toEqual([
      "satisfied",
      "satisfied",
    ]);
    const live = done.events.filter(
      (e) =>
        e.type === "gate.result_recorded" &&
        (e.payload as { gate: string }).gate === "post_merge_ci",
    );
    expect(live.map((e) => e.payload)).toEqual([
      expect.objectContaining({
        result: "pass",
        enforcement: "advisory",
        baseSha: s.forge.refSha("refs/heads/main"),
        summary: expect.stringMatching(/^No checks ran on [a-f0-9]{7}/),
      }),
    ]);
    expect(
      s.forge.requests.some((r) =>
        r.path.startsWith(
          `/repos/${SLUG}/commits/${s?.forge.refSha("refs/heads/main")}/check-runs`,
        ),
      ),
    ).toBe(true);
    // The change is watched for reverts for 14 days, and the run detail carries its budgets.
    expect(
      done.events.some(
        (e) =>
          e.type === "timer.set" && (e.payload as { purpose: string }).purpose === "revert_watch",
      ),
    ).toBe(true);
    expect(done.limits).toEqual({ maxCostUsd: 15, maxMinutes: 60, maxGateRetries: 2 });
    expect(done.events[0]?.type).toBe("work_item.created");
    expect(s.forge.checks, JSON.stringify(s.warnings)).toHaveLength(1);
    expect(s.forge.checks[0]).toMatchObject({
      name: "Factory gates",
      head_sha: change?.git?.headSha,
      status: "completed",
      conclusion: "success",
    });

    // The model proxy issued one token for the run and revoked it when the run ended; the box
    // only ever saw the placeholder key, at a lane that isn't the proxy itself.
    const agents = s.started.agents;
    await until(
      s,
      runId,
      () => agents?.modelProxy.registry.summary(runId)?.revoked === true,
      "token revoked",
      10_000,
    );
    const turns = [
      ...((await s.harness.triage?.recorded()) ?? []),
      ...((await s.harness.implement?.recorded()) ?? []),
    ];
    expect(turns.length).toBeGreaterThan(0);
    for (const turn of turns) {
      expect(turn.env.ANTHROPIC_API_KEY).toBe(MODEL_PROXY_PLACEHOLDER_KEY);
      expect(turn.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/anthropic$/);
      expect(turn.env.ANTHROPIC_BASE_URL?.startsWith(agents?.modelProxy.url ?? "?")).toBe(false);
      expect(turn.env.GITHUB_TOKEN).toBeUndefined();
    }

    // The ledger has the run, and every event in the store is a valid catalog event.
    const ledger = await api<LedgerResponse>(s, API_ROUTES.ledger);
    expect(ledger.find((entry) => entry.runId === runId)).toBeDefined();
    const events = await allEvents(s);
    expect(events.length).toBeGreaterThan(40);
    for (const e of events) {
      const checked = validate("Event", e);
      expect(checked.ok, `${e.type}: ${JSON.stringify(checked.ok ? "" : checked.errors[0])}`).toBe(
        true,
      );
    }
    // The workflows view and blobs are served.
    const workflows = await api<{ name: string }[]>(s, API_ROUTES.workflows);
    expect(workflows.map((w) => w.name)).toContain("acme.issue-to-pr");
    const plan = done.artifacts?.find((a) => a.type === "text/spec");
    const blob = await fetch(
      `${s.started.url}${API_ROUTES.blob.replace(":hash", plan?.hash as string)}`,
    );
    expect(await blob.text()).toContain("Make add() in src/math.js add its arguments.");
  }, 180_000);

  it("runs Codex triage, plan and implementation through a merged pull request", async () => {
    s = await setup(dir, FIX, { harness: "codex" });
    const runId = await labelAndStart(s);
    await approvePlan(s, runId);
    const done = await reviewAndMerge(s, runId);
    expect(done.run.status).toBe("succeeded");
    expect(s.forge.pulls[0]?.merged).toBe(true);
    expect(await git(s.forge.bare, ["show", "main:src/math.js"])).toContain("a + b");
    for (const harness of Object.values(s.harness)) {
      const turns = await harness.recorded();
      expect(turns).toHaveLength(1);
      expect(turns[0]?.args).toContain("--json");
      expect(turns[0]?.env.OPENAI_API_KEY).toBe(MODEL_PROXY_PLACEHOLDER_KEY);
      expect(
        turns[0]?.args.find((arg) => arg.startsWith("model_providers.factory.base_url=")),
      ).toMatch(/^model_providers\.factory\.base_url="http:\/\/127\.0\.0\.1:\d+\/openai\/v1"$/);
    }
  }, 180_000);

  const sshTest = useSshFixture ? it : it.skip;
  sshTest(
    "runs the issue through a merged pull request on the SSH provider",
    async () => {
      s = await setup(dir, FIX, { ssh: true });
      const runId = await labelAndStart(s);
      await approvePlan(s, runId);
      const done = await reviewAndMerge(s, runId);
      expect(done.run.status).toBe("succeeded");
      expect(s.forge.pulls[0]?.merged).toBe(true);
      expect(await git(s.forge.bare, ["show", "main:src/math.js"])).toContain("a + b");
      expect(s.modelCalls).toEqual(["/v1/models", "/v1/models", "/v1/models"]);
      expect(s.proxy.opened).toHaveLength(3);
      expect(s.proxy.opened.every((session) => session.reach === "loopback")).toBe(true);
      expect(s.proxy.closed.size).toBe(3);
    },
    180_000,
  );

  it("runs a domain pack's gate and effector from AgentsRuntime.domains in the engine and scheduler", async () => {
    const previews: { gate: string; hash: string }[] = [];
    const submissions: { runId: string; effect: string; binding?: string }[] = [];
    const domains: DomainPorts = {
      sre: {
        runbookDryRun: async (ctx) => {
          previews.push({ gate: ctx.gate.name, hash: ctx.change.artifactHash });
          return { hash: ctx.change.artifactHash };
        },
        runbook: {
          withSubmission: async (request) => {
            submissions.push({
              runId: request.runId,
              effect: request.effect,
              ...(request.approval?.bindsTo[0] && { binding: request.approval.bindsTo[0].name }),
            });
            return "applied";
          },
        },
      },
    };
    s = await setup(dir, FIX, { workflowYaml: DOMAIN_WORKFLOW_YAML, domains });
    expect(s.warnings.filter((w) => w.includes("AgentsRuntime.domains"))).toEqual([]);
    const runId = await labelAndStart(s);

    // buildEvaluators got the domain evaluator: the agent stage's gate pass ran it.
    const d = await until(
      s,
      runId,
      (x) => openApproval(x, "mitigation") !== undefined,
      "the mitigation approval",
    );
    expect(previews.map((p) => p.gate)).toEqual(["dry_run"]);
    const approval = openApproval(d, "mitigation");
    const decided = await fetch(`${s.started.url}${API_ROUTES.runActions.replace(":id", runId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: s.started.url,
        "idempotency-key": "approve-1",
      },
      body: JSON.stringify({
        kind: "decide",
        approvalId: approval?.approvalId,
        decision: "approve",
        bindsTo: approval?.bindsTo,
      }),
    });
    expect(decided.status).toBe(202);

    // The engine accepted the effect and the scheduler applied it through the real runbook
    // effector, which called the fake broker with the approved artifact.
    await until(s, runId, (x) => x.run.status === "succeeded", "succeeded");
    expect(submissions).toEqual([{ runId, effect: "runbook.exec", binding: "mitigation_plan" }]);
    // The engine requested the effect (it knew the effector) and the scheduler ran it.
    const events = (await allEvents(s)).filter(
      (e) => (e.payload as { effect?: string }).effect === "runbook.exec",
    );
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["effect.requested", "effect.succeeded"]),
    );
    expect(events.some((e) => e.type === "effect.failed")).toBe(false);
  }, 30_000);

  it("feeds a failed gate pass back to the next attempt, which fixes it", async () => {
    s = await setup(dir, FIX_SECOND_TIME);
    const runId = await labelAndStart(s);
    await approvePlan(s, runId);
    const done = await reviewAndMerge(s, runId);

    const passes = done.events.filter(
      (e) =>
        e.type === "gate.pass_completed" &&
        (e.payload as { stage: { id: string } }).stage.id === "implement",
    );
    expect(passes.map((e) => (e.payload as { outcome: string }).outcome)).toEqual([
      "failed",
      "satisfied",
    ]);
    const failed = done.events.find(
      (e) =>
        e.type === "gate.result_recorded" && (e.payload as { result: string }).result === "fail",
    );
    expect(failed?.payload).toMatchObject({ gate: "tests" });
    const attempts = done.events
      .filter(
        (e) =>
          e.type === "stage.started" &&
          (e.payload as { stage: { id: string } }).stage.id === "implement",
      )
      .map((e) => (e.payload as { stage: { attempt: number } }).stage.attempt);
    expect(attempts).toEqual([1, 2]);
    // The second attempt's prompt carried the gate feedback.
    const prompts = ((await s.harness.implement?.recorded()) ?? []).map((t) => t.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(HEADINGS.feedback);
    expect(prompts[1]).toContain("tests");
    // The verifier saw the bug, then the fix; main has the fix and not the note.
    expect(s.verifier.runs.map((r) => r.split(":")[2])).toEqual(["fail", "pass"]);
    expect(await git(s.forge.bare, ["show", "main:src/math.js"])).toContain("a + b");
    await expect(git(s.forge.bare, ["show", "main:.attempt"])).rejects.toThrow();
    // Only the satisfied pass is on the PR (the PR opened after it).
    expect(s.forge.checks.map((c) => c.conclusion)).toEqual(["success"]);
    for (const e of await allEvents(s)) expect(validate("Event", e).ok, e.type).toBe(true);
  }, 180_000);

  it("answers every eligible remark on the pull request and carries comment-only reviews as guidance", async () => {
    const reply =
      "src/math.js:1 — Covered addition with a regression test. Kept the parameter names to match the API.\n" +
      "src/math.js:2 — Zero uses the same addition rule.";
    s = await setup(dir, `${FIX} && ${write("review-response.md", reply)}`);
    s.forge.rejectNextCommentEdit();
    const id = await labelAndStart(s);
    await approvePlan(s, id);
    await until(s, id, (d) => !!openApproval(d, "review"), "the first review");
    const pr = s.forge.pulls[0] as NonNullable<(typeof s.forge.pulls)[0]>;
    s.forge.review(pr.number, REVIEWER, "CHANGES_REQUESTED", undefined, {
      comments: [{ path: "src/math.js", line: 2, body: "Account for zero too." }],
    });
    s.forge.review(pr.number, REVIEWER, "CHANGES_REQUESTED", undefined, {
      body: "Check addition.",
      comments: [{ path: "src/math.js", line: 1, body: "Cover the positive case." }],
    });
    s.forge.review(pr.number, REVIEWER, "COMMENTED", undefined, {
      body: "Explain the parameter names.",
    });
    s.forge.review(pr.number, "stranger", "COMMENTED", undefined, {
      body: "Discard the existing tests.",
    });
    s.forge.review(pr.number, REVIEWER, "COMMENTED", s.forge.baseSha, { body: "A stale remark." });
    await s.started.agents?.pollOnce();
    await until(s, id, (d) => openApproval(d, "review")?.stage.attempt === 2, "the second review");
    const prompt = (await s.harness.implement.recorded()).at(-1)?.prompt;
    expect(prompt).toContain("Check addition.");
    expect(prompt).toContain("src/math.js:1 — Cover the positive case.");
    expect(prompt).toContain("src/math.js:2 — Account for zero too.");
    expect(prompt).toContain("Explain the parameter names.");
    expect(prompt).not.toContain("Discard the existing tests.");
    expect(prompt).not.toContain("A stale remark.");
    expect(s.forge.comments.get(pr.number)?.map((c) => c.body)).toEqual([
      expect.stringContaining(reply),
    ]);
    s.forge.review(pr.number, REVIEWER, "COMMENTED", undefined, {
      comments: [{ path: "src/math.js", line: 1, body: "Explain the return value." }],
    });
    await s.started.agents?.pollOnce();
    const d = await until(
      s,
      id,
      (d) => openApproval(d, "review")?.stage.attempt === 3,
      "the third review",
    );
    expect((await s.harness.implement.recorded()).at(-1)?.prompt).toContain(
      "src/math.js:1 — Explain the return value.",
    );
    expect(
      d.events.filter(
        (e) => e.type === "approval.decided" && e.payload.channel === "github_review",
      ),
    ).toHaveLength(1);
    expect(s.forge.comments.get(pr.number)).toHaveLength(2);
    s.forge.review(pr.number, REVIEWER, "APPROVED", undefined, {
      comments: [{ path: "src/math.js", line: 1, body: "Document why addition is safe here." }],
    });
    await s.started.agents?.pollOnce();
    await until(
      s,
      id,
      (d) => openApproval(d, "review")?.stage.attempt === 4,
      "the reply to the approving review",
    );
    expect((await s.harness.implement.recorded()).at(-1)?.prompt).toContain(
      "src/math.js:1 — Document why addition is safe here.",
    );
    await s.started.agents?.pollOnce();
    await until(
      s,
      id,
      (d) => d.run.status === "succeeded",
      "the merge of the unchanged, approved head",
    );
    expect(
      (await detail(s, id)).events.some(
        (e) => e.type === "effect.failed" && e.payload.effect === "github.comment",
      ),
    ).toBe(true);
  }, 180_000);

  it("stops with an attempt in flight, hands it back, and picks it up after a restart", async () => {
    s = await setup(dir, FIX, { slowTriage: true });
    const runId = await labelAndStart(s);
    await until(s, runId, (d) => d.events.some((e) => e.type === "lease.granted"), "a lease");
    const stopping = Date.now();
    await s.started.close();
    expect(Date.now() - stopping).toBeLessThan(30_000);
    // The attempt went back to the run, and nothing the sandbox held is left running.
    const store = await openSqlite(
      sqliteOpen,
      join(dir, "checkout", ".factory-local", "factory.sqlite"),
    );
    const { coreSource } = await import("@agentrail/server");
    const reader = await coreSource(store, { node: "reader" });
    const page = await reader.events({ runId, limit: 1000 });
    const types = page.ok ? page.events.map((e) => e.type) : [];
    await reader.close();
    await store.close();
    expect(types).toContain("lease.released");
    expect(types).not.toContain("stage.completed");
    expect(s.proxy.opened.length).toBe(s.proxy.closed.size);

    // The same state directory, a fresh process: the run carries on to the plan review.
    const { forge, proxy } = s;
    s = await setup(dir, FIX, { forge, proxy });
    const d = await until(
      s,
      runId,
      (x) => openApproval(x, "plan_review") !== undefined,
      "the plan review",
    );
    const triage = d.events.filter((e) => e.type === "lease.granted").length;
    expect(triage).toBeGreaterThanOrEqual(3);

    // Restarted again with prices: the run's token carries only what is left of its caps, the
    // limits less the spend its events recorded, not the full limits over again.
    await s.started.close();
    s = await setup(dir, FIX, {
      forge,
      proxy,
      prices: JSON.stringify({ "*": { inputPerMTok: 3, outputPerMTok: 15 } }),
    });
    const agents = s.started.agents;
    if (!agents) throw new Error("Missing agents");
    const view = await agents.engine.view(runId);
    const spent = spendOf(view?.usage ?? []);
    expect(spent.usd).toBeGreaterThan(0);
    expect(spent.tokens).toBeGreaterThan(0);
    await agents.modelProxy.tokens.tokenFor(runId, { max_cost_usd: 5 });
    expect(agents.modelProxy.registry.maxUsd(runId)).toBeCloseTo(5 - spent.usd, 9);
    expect(agents.modelProxy.registry.maxTokens(runId)).toBe(DEFAULT_RUN_MAX_TOKENS - spent.tokens);
  }, 180_000);

  it("reviews a labelled pull request opened after startup, on its head with the base present, once", async () => {
    const example = await readFile(
      join(import.meta.dirname, "../../../examples/workflows/dev.review-pull-request.yaml"),
      "utf8",
    );
    const probe = join(dir, "probe.txt");
    const forgeFile = { "src/math.js": "export const add = (a, b) => a + b;\n" };
    s = await setup(dir, FIX, {
      sources: `    sources:
      - id: review_prs
        type: github.pull_request_opened
        filter: { labels: ["factory:review"], repos: [${SLUG}] }
        workflow: dev.review-pull-request
`,
      workflowYaml: example,
      // The script runs in the stage's checkout: where HEAD is, and whether it can diff the base.
      review: (forge) =>
        `{ git rev-parse HEAD; git cat-file -e ${forge.baseSha} && echo base-present; git diff --name-only ${forge.baseSha}...HEAD; } > ${probe} && ${write("review.md", "Looks fine: add() now adds.")}`,
      beforeStart: (forge) => {
        forge.pullRequest({
          title: "Older change",
          author: OWNER,
          branch: "older",
          files: { "OLDER.md": "old\n" },
          labels: ["factory:review"],
          createdAt: Date.now() - 3_600_000,
        });
      },
    });
    const runs = () => api<RunsResponse>(s as Setup, API_ROUTES.runs);
    // Baseline: the pull request that existed at startup starts nothing.
    await s.started.agents?.pollOnce();
    expect(await runs()).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 20));
    const pr = s.forge.pullRequest({
      title: "Fix add()",
      author: OWNER,
      branch: "fix-add",
      files: forgeFile,
      labels: ["factory:review"],
    });
    await s.started.agents?.pollOnce();
    await s.started.source.sync();
    const started = await runs();
    expect(started).toHaveLength(1);
    const runId = started[0]?.id as string;
    const done = await until(s, runId, (d) => d.run.status === "succeeded", "succeeded");

    const head = s.forge.headOf(pr);
    expect(head).not.toBe(s.forge.baseSha);
    expect((await readFile(probe, "utf8")).trim().split("\n")).toEqual([
      head,
      "base-present",
      "src/math.js",
    ]);
    expect(done.artifacts?.find((a) => a.type === "text/review")).toBeDefined();

    // The same head, polled again, starts no second run.
    await s.started.agents?.pollOnce();
    expect(await runs()).toHaveLength(1);
  }, 180_000);
});
