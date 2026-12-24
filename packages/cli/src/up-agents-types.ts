import type { AgentStageDeps, HarnessFactory, SkillFetcher } from "@agentrail/agent-stage";
import type { Principal, RunActionRequest, WorkflowsResponse } from "@agentrail/contracts";
import type { CredentialStore } from "@agentrail/github-app";
import type { Connection } from "@agentrail/intake";
import type { Price } from "@agentrail/model-proxy";
import type { OutboundTransport } from "@agentrail/net/outbound-transport";
import type { RelayConnection } from "@agentrail/relay/client";
import type { SandboxProvider } from "@agentrail/sandbox";
import type { CoreSource, Serve, StartOptions, TeamOptions } from "@agentrail/server";
import type { WebSocketLike } from "@agentrail/slack";
import type { EventStore } from "@agentrail/store";
import type { GitAuth, JudgeAccess, VerifierSettings } from "@agentrail/verify";
import type {
  AgentStageRequest,
  BlobStore,
  CompiledFactory,
  Coordinator,
  createScheduler,
  GitProxy,
  HandoffAuthority,
  Result,
  SchedulerOptions,
  workflowEngine,
} from "@agentrail/workflow";
import type { InputGate } from "./up-agents-input.ts";
import type { UpArgs } from "./up-args.ts";
import type { wireContextPrompt } from "./up-context-prompt.ts";
import type { DomainPorts } from "./up-domains.ts";
import type { wireFactoryMcp } from "./up-factory-mcp.ts";
import type { FindingsSchedule } from "./up-findings.ts";
import type { BotIdentity } from "./up-github.ts";
import type { IntegrationSettings } from "./up-integrations.ts";
import type { McpGatewayRuntime } from "./up-mcp-docker.ts";
import type { ModelProxy } from "./up-model-proxy.ts";
import type { AgentSandboxes } from "./up-sandboxes.ts";
import type { SecretStore } from "./up-secrets.ts";
import type { ServeWorkersPlan, ServeWorkersRuntime, ServingWorkers } from "./up-serve-workers.ts";
import type { LiveSessions } from "./up-wave4-sessions.ts";

/** What tests (and later adapters) can replace. Everything has a production default. */
export interface AgentsRuntime {
  /** Trusted publication and directory authority for typed spawn inputs. */
  handoffs?: HandoffAuthority;
  /** The GitHub connection. Default: the stored App (or GITHUB_TOKEN with --github-token). */
  connection?: Connection;
  credentials?: CredentialStore;
  /** The bot the factory acts as. Default: the App's `<slug>[bot]`, or the token's user. */
  bot?: BotIdentity;
  env?: Record<string, string | undefined>;
  /** Replaces the supervised factory-net git proxy. */
  gitProxy?: GitProxy;
  /** The upstream credential the git proxy adds. Default: the connection's installation token. */
  gitCredential?: AgentStageDeps["gitCredential"];
  /** Model proxy prices (enables dollar caps) and an upstream fetch (tests). */
  prices?: Record<string, Price>;
  modelFetch?: typeof fetch;
  /** The Docker egress gateway's sandboxes (P1-30). */
  gateway?: AgentSandboxes;
  localProvider?: SandboxProvider;
  harnesses?: (request: AgentStageRequest) => Readonly<Record<string, HarnessFactory>>;
  skills?: SkillFetcher;
  /** Where gates and the change source fetch a repository. Default `https://<host>/<slug>.git`. */
  cloneUrl?: (repo: string) => string;
  gitAuth?: GitAuth;
  resolveRepo?: SchedulerOptions["resolveRepo"];
  /** The verifier sandbox for execution gates. Default: Docker. */
  verifier?: VerifierSettings;
  judge?: JudgeAccess;
  /**
   * The ports of the Phase 4 domain packs (#384, up-domains.ts): brokers, evidence sources and
   * bench providers. Every complete port is registered, even one no current workflow uses, since
   * a pinned run may still need it. The packaged CLI supplies none, so until a host embedding
   * `factory up` supplies them here, a workflow with a domain effector (devops, sre, pm, design)
   * refuses startup, and one with a domain gate, from any pack, starts with a warning.
   */
  domains?: DomainPorts;
  /** Intake and GitHub review polling (default 30 s). */
  intervalMs?: number;
  /** The scheduler's idle poll and the run watcher (default 1 s). */
  pollMs?: number;
  /** How often the forge is read after the merge, per subject (default 30 s). */
  observeMs?: number;
  /** How long a live gate that names no checks waits for some to appear (default 2 min). */
  liveGraceMs?: number;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  maxConcurrent?: number;
  telemetryFetch?: typeof fetch;
  now?: () => number;
  /**
   * The engine's monotonic clock, which a lookup effect's redelivery waits on (ADR-0018). Tests
   * across processes speed it up; default `performance.now`.
   */
  coreMonotonic?: () => number;
  /** How long a taken outbox row is hidden before it may be delivered again (default 5 min). */
  effectVisibilityMs?: number;
  /** `--serve-workers`: factory-net's API and data plane, and this machine's key (tests). */
  serveWorkers?: ServeWorkersRuntime;
  reviews?: Parameters<ReturnType<typeof createScheduler>["workers"]["reviews"]["configure"]>[0];
  control?: Parameters<ReturnType<typeof createScheduler>["workers"]["control"]["configure"]>[0];
  /** Where the integrations' secrets are (P2-39). Default: the platform's (up-secrets.ts). */
  secrets?: SecretStore;
  /**
   * Every outbound call of the integrations: Slack's Web API, Linear, notifications, OAuth (the
   * DNS-checked transport, P2-30). Tests answer with fakes.
   */
  transport?: OutboundTransport;
  /** Slack's Socket Mode WebSocket. Default the runtime's `WebSocket`. */
  slackWebSocket?: (url: string) => WebSocketLike;
  /** Where the MCP gateway runs. Default: a container on its own Docker network. */
  mcpGateway?: McpGatewayRuntime;
  /** The relay's HTTP client (tests). Default `fetch`. */
  relayFetch?: RelayConnection["fetch"];
  /** GitLab's API with --forge gitlab (#94). Default: the outbound transport. */
  forgeFetch?: (url: URL, init: RequestInit) => Promise<Response>;
  /** Linear's GraphQL endpoint (tests: a loopback fake). */
  linearEndpoint?: string;
  /**
   * Runs solo mode's startup sweep (P2-R3a M7). Default: runs it. Tests hold it, to see that
   * nothing is admitted until it ends.
   */
  startupSweep?: (sweep: () => Promise<boolean>) => Promise<unknown>;
  /** How long shutdown waits for admitted requests (default `DRAIN_MS`, 10 s). */
  drainMs?: number;
}

/** What `factory up` passes `startServer` for Wave 3 (P2-38's options and P2-39's mounts). */
export type AgentsServerOptions = Pick<
  StartOptions,
  | "context"
  | "wave4"
  | "connections"
  | "mcpSetup"
  | "push"
  | "link"
  | "mcp"
  | "factoryMcpSessions"
  | "factoryMcpSessionRevoke"
>;

/** The coordinator the server calls; `fallback` takes actions on runs the engine doesn't know. */
export type RoutedCoordinator = Coordinator & {
  fallback?: (runId: string, action: RunActionRequest) => Promise<Result<void>>;
};

export type AgentsStarted = {
  coordinator: RoutedCoordinator;
  blobs: BlobStore;
  workflows: () => WorkflowsResponse;
  factory: CompiledFactory;
  modelProxy: ModelProxy;
  engine: ReturnType<typeof workflowEngine>;
  scheduler: ReturnType<typeof createScheduler>;
  /** One intake scan and one review pass now (tests; the loops do this on their own). */
  pollOnce(): Promise<void>;
  /** `--serve-workers`: who this coordinator is, and where workers and replicas reach it. */
  serving: ServingWorkers | undefined;
  /** `--serve-workers`: what the server serves the team from (directory, changes, nodes). */
  team: TeamOptions | undefined;
  /** Context, connections, push, the Slack link page and the factory MCP, for the server. */
  server: AgentsServerOptions;
  /** The integrations as configured (P2-39). */
  integrations: IntegrationSettings;
  /**
   * The weekly findings schedule (P2-44), started by `start`. `tick()` waits for a tick in
   * progress (ticks run one at a time), then looks again (tests).
   */
  findings: FindingsSchedule;
  /**
   * The coordinator's one ring of live harness events (ADR-0020 §5), which `runSession` reads.
   * P2-40b's `sessionEvents` handler appends to it.
   */
  sessions: LiveSessions;
  /**
   * What each attempt's request is given as its context pack and intent briefing (P2-42), built
   * with a fanout branch's partition paths (P2-49): the one the scheduler's request builder calls
   * (tests). Undefined without a context service.
   */
  contextPrompt: ReturnType<typeof wireContextPrompt>;
  /** The webhook listener (`--hooks-port`), once started. */
  hooks: { port: number } | undefined;
  /**
   * The factory MCP at `/mcp`, once `start` gave it the server's origin: its session issuer is
   * the coordinator's (`sessions.issue`), for the gateway's upstream credential path.
   */
  factoryMcp(): ReturnType<typeof wireFactoryMcp> | undefined;
  /** Starts the loops. `url` is the web app's base URL, for pull request bodies and check runs. */
  start(url: string): void | Promise<void>;
  /**
   * Admits no more input from the server or a listener, and waits (at most `drainMs`) for what
   * was admitted (P2-R3a M7). `close` does this first; `factory up` calls it before it closes
   * the server, so a request in flight finishes against services that are still running.
   */
  stopInput(): Promise<void>;
  /** The input gate's state, and how many admitted calls are running (tests, diagnostics). */
  input: Pick<InputGate, "state" | "inFlight">;
  close(): Promise<void>;
};

export type AgentsInput = {
  args: UpArgs;
  /** The directory holding `.factory/`. */
  root: string;
  /** Where relative paths on the command line (`--prices`) resolve. Default: the process's. */
  cwd?: string;
  stateDir: string;
  store: EventStore;
  source: CoreSource;
  owner: Principal;
  version: string;
  rt: AgentsRuntime;
  warn: (message: string) => void;
  /** `--serve-workers`: the identity and addresses `factory up` already decided. */
  plan?: ServeWorkersPlan;
  /** The runtime's HTTP server, for the webhook listener (`--hooks-port`). */
  serve?: Serve;
};
