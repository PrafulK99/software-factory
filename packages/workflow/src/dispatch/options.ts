import type { NodeId, StageInstance } from "@agentrail/contracts";
import type { StoreTransaction } from "@agentrail/store";
import type {
  AgentStageRequest,
  GitProxy,
  GitSession,
  LeaseId,
  PathReservations,
  Result,
} from "../contract.ts";
import type { AttemptRequestOptions, ResolveRepo } from "../dispatch-request.ts";
import type { WorkflowEngine } from "../engine.ts";
import type { ProxyReservation } from "../loop-reservation.ts";
import type { SessionEventRing } from "../worker-session.ts";

/**
 * What the transport proved about a worker (`PeerIdentity` in `@agentrail/sync`, cut down). The
 * routes admit it before every call; the one-process path admits its own worker.
 */
export type WorkerGrant = {
  /** The stable key the transport proved (the tailnet's stable node id, `unix:<uid>`, `local`). */
  key: string;
  /** The pools its grant allows. `*`: every pool (the one-process worker). */
  pools: readonly string[] | "*";
  /** The tags pools' `worker_tags` match against, from the grant. `*`: any. */
  tags: readonly string[] | "*";
  /** Its sandboxes reach the coordinator through the relay, so a lease needs a data-plane grant. */
  relay: boolean;
  /** It writes the coordinator's own blob store (the one-process path): no upload receipts. */
  trusted: boolean;
  /**
   * A person's own machine (its identity has an owner), not a tagged node. It may offer only
   * sandbox providers that enforce default-deny egress (ADR-0014 "Joining", rule 5).
   */
  person?: boolean;
  /**
   * The names the transport proved this node answers to on the tailnet (P2-R2 L3): its tailnet
   * host name and, when the tailnet gives it one, its MagicDNS name, from WhoIs for the call that
   * carried the grant. A worker's preview is recorded only on one of them. Absent: the transport
   * passed none. A worker behind the relay is then known by its node id alone, which the tailnet
   * transport proves is its tailnet host name; any other worker has no tailnet name here.
   */
  tailnetNames?: readonly string[];
};

/**
 * The tailnet ports a worker publishes its previews on unless it is told others
 * (`--preview-ports`, ADR-0020 §3).
 */
export const PREVIEW_PORTS: { readonly first: number; readonly last: number } = {
  first: 7400,
  last: 7449,
};

/**
 * How to ask the transport for a worker's grant as it stands now, when one of its claims is about
 * to be assigned (R1a-H8): a long-polled claim outlives the authentication its request started
 * with, and a quiet worker makes no other call that would carry a revocation.
 *
 * The dispatcher keeps one per worker, from its latest call, so it is plain data (R1d): `proof`
 * is what the transport proves the worker again from (its identity and the transport fields its
 * call carried, never the call, whose body may be a 256 MiB upload), and `ask` is the transport's
 * check, one for every call, so it holds nothing of any one call. `ask` answers undefined when
 * the worker holds no worker grant now, and `unavailable` when that can't be told now
 * (factory-net didn't answer).
 */
export type GrantCheck<P = unknown> = {
  proof: P;
  ask(proof: P): Promise<WorkerGrant | undefined | "unavailable">;
};

/** Timers, for tests that drive time. Default `setTimeout`/`clearTimeout`. */
export type DispatchTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export const REAL_TIMERS: DispatchTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The providers whose sandboxes can reach only the relay (Docker's egress gateway; SSH, ADR-0012). */
export const DEFAULT_DENY = new Set(["docker", "ssh"]);

/** The worker of the one-process path: every pool, every tag, the coordinator's own store. */
export const LOCAL_GRANT: WorkerGrant = {
  key: "local",
  pools: "*",
  tags: "*",
  relay: false,
  trusted: true,
};

/**
 * What a lease gets, each lapsing on the clock of the process that enforces it (ADR-0018). All
 * optional: without `git` the executor opens its own session, as in Phase 1, and no push evidence
 * is checked.
 */
export type LeaseAccess = {
  /** Current credentials registered by the coordinator, for scrubbing client-authored text. */
  credentials?: () => Iterable<string>;
  git?: {
    proxy: GitProxy;
    /** The upstream credential the proxy fetches when it needs one. Never sent to a worker. */
    credential(
      repo: string,
      signal: AbortSignal,
    ): Promise<Result<{ token: string; expiresAt: number }>>;
    /** Where the attempt's sandbox connects from. */
    reach(request: AgentStageRequest, worker: WorkerGrant): "loopback" | "docker";
    /**
     * Whether a lease for this worker gets a git session at all (Wave 3b, P2-F49). Default: every
     * worker. Solo mode's trusted in-process executor opens its own session, so only an untrusted
     * worker (a Factory MCP session) needs the dispatcher to open one and keep its push records.
     */
    enabledFor?(worker: WorkerGrant): boolean;
  };
  /**
   * Model-proxy tokens per lease (P2-20). `id` is the dispatcher's, scoped to the lease
   * (`mt:<leaseId>`), and recorded under writer authority before the mint (P2-F27): the proxy
   * keys the token by it, so the node that may write the store can revoke a token whose mint's
   * answer it never saw. A proxy should keep a revoked id, so a mint that arrives after its
   * revocation mints nothing.
   */
  model?: {
    /** Mint only when each upstream call atomically reserves its worst-case cost against this shared grant. */
    mintReserved?(
      lease: {
        id: string;
        runId: string;
        leaseId: LeaseId;
        stage: StageInstance;
        expiresAt: number;
        cap: number;
      },
      reservation: ProxyReservation,
    ): Promise<Result<{ token: string; expiresAt: number }>>;
    mint(lease: {
      id: string;
      runId: string;
      leaseId: LeaseId;
      stage: StageInstance;
      expiresAt: number;
      cap: number;
    }): Promise<Result<{ token: string; expiresAt: number }>>;
    renew?(id: string, expiresAt: number): Promise<Result<void>>;
    revoke(id: string): Promise<void>;
  };
  /** factory-net's data plane (P2-06): a remote worker's relay traffic, per lease. */
  dataPlane?: {
    installGrant(grant: {
      id: string;
      peerId: string;
      expiresAt: number;
      /** The latest a renewal may move it to, fixed at install: the lease's hard cap. */
      maxExpiresAt?: number;
      gitSessionId?: string;
      modelToken?: string;
    }): Promise<Result<void>>;
    renewGrant(id: string, expiresAt: number): Promise<Result<void>>;
    revokeGrant(id: string, maxExpiresAt?: number): Promise<Result<void>>;
  };
  /**
   * The broker's lease deadline per run token (P2-07), in epoch seconds. `renewLease` says what it
   * did (`BrokerRenewal`, P2-F27): a claim's handover needs `renewed` or `no_token` before the
   * assignment is handed out, as it needs every other grant moved, and a `renewed` deadline counts
   * in the time the assignment has left.
   */
  broker?: {
    renewLease(
      runId: string,
      leaseId: string,
      expiresAt: number,
    ): BrokerRenewal | Promise<BrokerRenewal>;
    revokeLease(runId: string, leaseId: string): Promise<unknown>;
  };
};

/**
 * The broker's answer to a lease renewal (`LeaseRenewal` in `@agentrail/broker`). `renewed`: its
 * deadline for the lease is now `expiresAt` (epoch seconds), which its tokens are checked against.
 * `no_token`: no token was registered under the lease yet, so it holds no deadline for it (the
 * first token brings the lease's own). `ended`: the lease is over at the broker.
 */
export type BrokerRenewal =
  | { status: "renewed"; expiresAt: number }
  | { status: "no_token" }
  | { status: "ended" };

export type DispatcherOptions = {
  engine: WorkflowEngine;
  resolveRepo: ResolveRepo;
  /**
   * What the coordinator adds to an attempt's request when it builds it (P2-46, ADR-0019 §7–§8):
   * the resolved task profile's archive (`resources`) and the attempt's context (`context`).
   * Absent: requests carry neither, as before Wave 4.
   */
  requestOptions?: AttemptRequestOptions;
  /**
   * The coordinator's in-memory ring of live harness events (ADR-0020 §5, P2-41): the dispatcher
   * appends what `sessionEvents` reports under a live fence, and ends a lease's stream wherever
   * the lease ends (P2-40b). The server reads the same ring (P2-47). Absent: no live session is
   * kept.
   *
   * `open`, when the ring has it (`factory up`'s, P2-48): told the run's live agent lease when
   * its assignment is handed out, so a viewer finds the stream before its first event. Never
   * called for a lease that has ended, as nothing is appended for one: either would register
   * the lease again after its `end`.
   */
  sessions?: SessionEventRing & { open?(lease: { runId: string; leaseId: string }): void };
  /**
   * The tailnet ports the team's workers publish previews on (`--preview-ports`): a preview's
   * URL is recorded only on one of them. Default `PREVIEW_PORTS` (7400–7449). `previewsOn`
   * sets it once the dispatcher exists.
   */
  previewPorts?: { first: number; last: number };
  /**
   * The context domain's path reservations (P2-40b): what a partitioned fanout's branch takes
   * for its partition's paths before its lease is recorded, holds with the lease and gives back
   * where the lease ends. Absent: nothing is reserved, as before. `reserveThrough` sets it once
   * the dispatcher exists.
   */
  reservations?: PathReservations;
  /** This coordinator's node id, for the welcome. Default: the engine's. */
  node?: NodeId;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  access?: LeaseAccess;
  /** How often a long-polled claim looks again when nothing wakes it. Default 250 ms. */
  pollMs?: number;
  /** How long a claimed attempt has to prepare its request. Default 120 s. */
  requestPrepareMs?: number;
  /**
   * Told when a claim was granted a lease and starts preparing its request (the repository's
   * base, the inputs), which may take a while: the scheduler stops waiting for its own worker's
   * claim then (M7).
   */
  onPreparing?(worker: NodeId): void;
  /**
   * The timers a lease is renewed with while the dispatcher holds it for its worker: from a
   * claim until its assignment is handed out, and while a report is checked. A claim's
   * preparation and handover deadlines are watched on them too.
   */
  timers?: DispatchTimers;
  /**
   * This process's monotonic clock, in ms, for the preparation and handover deadlines.
   * Default `performance.now`.
   */
  monotonic?: () => number;
  /**
   * R3e N1: the worker a run is held for, or undefined when it is held for none. A held run's
   * attempts (its agent attempt, and each fanout branch) go only to that worker's `claimRun` for
   * that run: never to another worker, never to the coordinator's own local worker, and never to
   * an unrestricted `claim`, the held worker's included. Asked when a claim picks its candidates
   * (no `tx`), and again in the transaction that finally admits the lease (`tx`: read the hold in
   * it), so a hold placed while a claim was being prepared still wins: that claim hands its lease
   * back, and the attempt is offered again at once. A hold that ends (its session expired or was
   * revoked) frees the run at once. A lookup that throws holds the run for nobody: it is reported,
   * and the run is skipped for every claim until the lookup answers. `factory up` passes the live
   * Factory MCP sessions' lookup (P2-F60, `factorySessions(store, clock).heldFor`).
   */
  heldFor?(runId: string, tx?: StoreTransaction): NodeId | undefined | Promise<NodeId | undefined>;
  onError?(error: unknown): void;
};

/** What a lease's grants were opened with or moved to, as their adapters confirmed (R1e). */
export type Confirmed = {
  git?: GitSession;
  model?: { id: string; token: string; expiresAt: number };
  dataPlane?: { grantId: string; expiresAt: number };
  /**
   * The broker's deadline for the lease as it answered a renewal (`renewed`), in ms; absent while
   * it holds none (`no_token`) (P2-F27).
   */
  broker?: { expiresAt: number };
  /**
   * The deadline the context domain confirmed for the lease's path reservation, in ms (P2-F77,
   * M2): absent for a lease that holds none.
   */
  paths?: { expiresAt: number };
};

/** A range of ports a preview may be published on; undefined when `range` isn't one. */
export function portRange(
  range: { first: number; last: number } | undefined,
): { first: number; last: number } | undefined {
  if (!range) return undefined;
  const { first, last } = range;
  return Number.isInteger(first) &&
    Number.isInteger(last) &&
    first >= 1024 &&
    last <= 65535 &&
    first <= last
    ? { first, last }
    : undefined;
}
