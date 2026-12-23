import type {
  ApprovalChannel,
  AutonomyAuditSampledPayload,
  DecisionAuthoritySnapshot,
  DirectoryAuthentication,
  ErrorInfo,
  EvidenceRef,
  FencedHumanFallback,
  IntakeEventReceivedPayload,
  Principal,
  RiskTier,
  RunActionRequest,
  StageInstance,
  TemplatePin,
  TimerPurpose,
  Usage,
  WorkItem,
} from "@agentrail/contracts";
import type { Fact, Json } from "@agentrail/core";
import type { ChangeStats, UNKNOWN_CHANGE } from "../cel.ts";
import type { CompiledWorkflow } from "../compile.ts";
import type {
  ApprovalPolicies,
  BudgetPolicy,
  DirectoryView,
  EffectGuarantee,
  IntegrationResult,
  ProducedArtifact,
  SpawnOrigin,
  TeamPolicyView,
} from "../contract.ts";
import type { PullState, RevertFound } from "../observe.ts";
import type { PreflightResultBody, PreflightRules } from "../preflight.ts";
import type { Lineage, SpawnResultBody } from "../spawn.ts";
import type { GuidanceOutcome } from "./session.ts";

/** An agent stage outcome as the worker reports it: the resume bundle is stored, by hash. */
export type OutcomeBody =
  | {
      kind: "submitted";
      artifacts: ProducedArtifact[];
      usage: Usage;
      summary?: string;
      transcript?: EvidenceRef;
      resume?: string;
    }
  | {
      kind: "question";
      questionId: string;
      question: string;
      options?: string[];
      usage: Usage;
      resume?: string;
      transcript?: EvidenceRef;
    }
  | { kind: "no_op"; reason: string; usage: Usage; transcript?: EvidenceRef }
  | { kind: "budget_exceeded"; usage: Usage; resume?: string; transcript?: EvidenceRef }
  | {
      kind: "failed";
      error: ErrorInfo;
      retryable: boolean;
      usage: Usage;
      resume?: string;
      transcript?: EvidenceRef;
    }
  | { kind: "canceled"; usage: Usage };

/** A merge's answer as the `integrate_result` command carries it. */
export type IntegrateResultBody =
  | {
      ok: true;
      value: IntegrationResult;
      /**
       * The merged change's paths and size, read by the scheduler before this answer is decided
       * (P2-R3a H8), or `unknown` when they couldn't be read. Absent from a row delivered before
       * Wave 3b: read from the cache, and unknown when it has none.
       */
      stats?: ChangeStats | typeof UNKNOWN_CHANGE;
    }
  | { ok: false; error: ErrorInfo & { retryable?: boolean } }
  /** The run had moved past it when the row was delivered: nothing was merged. */
  | { skipped: true };

export type EffectResultBody =
  | { ok: true; result: Record<string, unknown>; externalUrl?: string }
  | { ok: false; error: ErrorInfo; retryable: boolean };

export type RunCommand =
  | { type: "model_withdrawal_cancel" }
  | import("../wait.ts").WaitCommand
  | import("./review-previews.ts").ReviewBody
  | import("./control.ts").ControlBody
  | {
      type: "submit";
      auditSample?: AutonomyAuditSampledPayload;
      runId: string;
      /** The work item without `createdAt`: the decision stamps it, so a retried delivery is the same command. */
      workItem: Omit<WorkItem, "createdAt">;
      template: TemplatePin;
      configDigest: string;
      params?: Record<string, unknown>;
      initiator: Principal;
      /**
       * Wave 4 (ADR-0019 §6): the run's expected cost, from the coordinator's estimate before it
       * submitted (pure over the ledger). Admission reserves it, capped by the run's own cost
       * limit. Absent when there is no estimate: the run's limit is reserved instead, or nothing.
       */
      estimateUsd?: number;
      /**
       * Wave 4 (P2-40b): where a spawned child came from, as the coordinator read it from the
       * parent's own row (`spawnedBy`): `run.created` records `parentRunId` and `riskFloor`, and
       * the run waits blocked as `waiting_on_dependency` until what it depends on has merged.
       */
      spawn?: SpawnOrigin;
    }
  | { type: "intake"; payload: IntakeEventReceivedPayload }
  | {
      type: "lease_granted";
      stage: StageInstance;
      leaseId: string;
      epoch: number;
      worker: string;
      expiresAt: number;
      heartbeatSeconds: number;
      /** The lease this one replaces, when the scheduler reclaimed an expired attempt. */
      replaces?: string;
    }
  | { type: "lease_released"; stage: StageInstance; leaseId: string }
  /**
   * Phase 2 (ADR-0014): a worker reported under a lease that had ended while another lease was
   * granted for the same attempt, so the attempt ran twice. Keyed `conflict:<stale>:<current>`.
   */
  | { type: "lease_conflict"; stage: StageInstance; leaseIds: [string, string] }
  /**
   * A scheduler found the attempt's lease expired (its worker stopped renewing it) and holds the
   * stream now. The run is `stalled` until a worker runs the attempt again.
   */
  | { type: "lease_expired"; stage: StageInstance; leaseId: string }
  | {
      type: "agent_outcome";
      stage: StageInstance;
      leaseId: string;
      outcome: OutcomeBody;
      /** What the submitted change touches, for the risk rules. */
      change?: ChangeStats;
    }
  | { type: "gate_events"; passId: string; events: { type: string; payload: Json }[] }
  | {
      type: "gate_pass_finished";
      passId: string;
      outcome: "satisfied" | "failed" | "error" | "inconclusive";
      feedback?: { hash: string };
    }
  | {
      type: "open_approval";
      authority?: DecisionAuthoritySnapshot;
      /** The coordinator has both a submission fence and the scope's durable audit queue. */
      autoDispatchAvailable?: boolean;
      stage: StageInstance;
      resolver: {
        codeowners?: string;
        changedPaths?: string[];
        teams?: Record<string, Principal[]>;
      };
    }
  /**
   * What the scheduler saw of a pull request: the merge it queued (`merge`, keyed by the merge
   * effect) or the revert it opened (`revert`). Sent only when there is news: merged, closed, or
   * out of the queue.
   */
  | { type: "observed"; subject: "merge" | "revert"; key: string; pull: PullState }
  /** A `verify_live` gate's result on the commit that landed. */
  | {
      type: "live_result";
      passId: string;
      gate: string;
      result: "pass" | "fail" | "error";
      summary: string;
    }
  /** The revert watch's search, through the outbox when its timer fired. */
  | {
      type: "revert_watch_result";
      timerId: string;
      result:
        | { ok: true; found: RevertFound | null }
        | { ok: false; error: ErrorInfo; retryable: boolean }
        | null;
    }
  | { type: "dismiss_review"; approvalId: string; reviewId: number }
  | { type: "finish_reviews"; approvalId: string }
  | { type: "effect_started"; key: string }
  | {
      type: "effect_result";
      key: string;
      result: EffectResultBody | FencedHumanFallback | { skipped: true } | null;
    }
  | { type: "timer_fired"; timerId: string; purpose: TimerPurpose }
  /**
   * A connection check's result (preflight.ts), through the outbox when its timer fired. `null`:
   * the check returned something JSON can't carry, which counts as a check that couldn't run.
   */
  | { type: "preflight_result"; timerId: string; result: PreflightResultBody | null }
  /** A connection changed (or may have): a run waiting on one checks again now. */
  | { type: "preflight_recheck" }
  /**
   * Phase 2 (P2-37): a fanout branch appends a note to the run's blackboard, under the lease it
   * holds (core checks it in this command's transaction, `fencedBy`, P2-R3d H3). `previousDigest`
   * is the revision it read; a write over another is refused.
   */
  | {
      type: "blackboard_append";
      stage: StageInstance;
      leaseId: string;
      text: string;
      previousDigest?: string;
    }
  /** Phase 2 (P2-37): the merge of a partitioned fanout's branches, through the outbox. */
  | { type: "integrate_result"; timerId: string; result: IntegrateResultBody | null }
  /**
   * Wave 4 (ADR-0020 §5, P2-40b): what a worker's executor did with the live guidance its lease's
   * renewals carried, under the lease it holds (core checks it in this command's transaction).
   * Each guidance still waiting under that lease gets its `session.guidance_delivered`, once.
   */
  | {
      type: "guidance_delivered";
      stage: StageInstance;
      leaseId: string;
      delivered: { id: string; outcome: GuidanceOutcome }[];
    }
  /**
   * Wave 4 (ADR-0020 §4, P2-40b): a worker's report that its attempt's preview port is published,
   * under the lease it holds. Recorded as `preview.opened`, once per `pv:<leaseId>:<port>`.
   */
  | {
      type: "preview_opened";
      stage: StageInstance;
      leaseId: string;
      port: number;
      url: string;
      /** The worker that serves it: the lease's holder. */
      node: string;
    }
  /** The preview stopped before its lease ended (its app died, its port couldn't be published). */
  | {
      type: "preview_closed";
      stage: StageInstance;
      leaseId: string;
      previewId: string;
      detail?: string;
    }
  /**
   * Wave 4 (P2-40b): the creation of a spawn stage's planned children, through the outbox
   * (spawn.ts). `null`: the job returned something JSON can't carry, which counts as a creation
   * that couldn't run.
   */
  | { type: "spawn_result"; timerId: string; result: SpawnResultBody | null }
  /**
   * Wave 4 (P2-40b): a spawned child looks at what it depends on again (one of them merged, or
   * its siblings were just created). It starts once every dependency has merged.
   */
  | { type: "dependency_check" }
  /**
   * Wave 4 (P2-40b): the dispatcher went to reserve a partitioned fanout branch's paths before
   * granting its lease, and another holder's live reservation overlaps them (`PathReservations`).
   * No lease was recorded. The branch waits, the run is `blocked` as `conflict`, and a timer
   * offers the branch again at `retryAt`, when the reservations in its way end.
   */
  | {
      type: "reservation_conflict";
      stage: StageInstance;
      /** This branch's globs that overlap (`blocked.paths`). */
      paths: string[];
      /** The other run, when a run holds them (`blocked.conflictsWith`). */
      conflictsWith?: string;
      /** Who holds them, for the block's text. */
      holders?: string[];
      retryAt: number;
    }
  | {
      type: "action";
      action: RunActionRequest;
      actor: Principal;
      /** Where a decision was made, when not the web app (a GitHub review). Set only by trusted code. */
      channel?: ApprovalChannel;
      reviewApprovalId?: string;
      /**
       * Phase 2 (ADR-0015): the proof the edge authenticated (`Coordinator.act`'s
       * `via.authenticatedBy`), set only by trusted code. In team mode the action is refused
       * unless it still names `actor` in the directory this command's transaction read.
       */
      authenticatedBy?: DirectoryAuthentication;
    };

export type DomainDeps = {
  modelWithdrawal?: true;
  handoffs?: import("../spawn-inputs.ts").HandoffAuthority;
  calendars?: import("../wait.ts").ChangeCalendars;
  restrictedRecorder?: import("./artifacts.ts").RestrictedArtifactRecorder;
  /** Run configurations by `configDigest`. The engine loads a run's before deciding for it. */
  configs: { get(digest: string): CompiledWorkflow | undefined };
  /**
   * JSON content of artifacts by hash (triage results), and change stats by change hash. `size`:
   * the byte length of a blob the engine loaded, which a gate stage publishes as an output (issue
   * #384); undefined when the blob isn't stored or wasn't loaded.
   */
  contents: {
    get(hash: string): unknown;
    stats(hash: string): ChangeStats | undefined;
    size?(hash: string): number | undefined;
  };
  approvals: EngineApprovalPolicies;
  budget: BudgetPolicy;
  /**
   * Whether an effector needs a satisfied approval; undefined for an unknown effector. Phase 2
   * (ADR-0018): what a repeated delivery of it may do; absent or undefined means `lookup`.
   */
  effectors: {
    requiresApproval(name: string): boolean | undefined;
    guarantee?(name: string): EffectGuarantee | undefined;
  };
  identity: {
    /** The factory's owner: the last-resort approver, and the workflow maintainer in solo mode. */
    owner: Principal;
    /** The bot identity agents act as. */
    agent: Principal;
    /** Who may waive gates and settle inconclusive ones. Default: the owner. */
    overrideActors?: Principal[];
  };
  /** The longest a wait without its own deadline lasts. Default 7 days. */
  waitMs?: number;
  /** Retryable effect failures: how many tries in all, and the first backoff. */
  effectRetries?: { max: number; backoffMs: number };
  /** How long a queued merge may wait for its merge queue before the run blocks. Default 24 h. */
  mergeQueueMs?: number;
  /** How long to poll required checks before failing a direct merge. Default 60 min. */
  mergeChecksMs?: number;
  /** Interval between direct merge attempts while required checks are pending. Default 60 s. */
  mergeChecksPollMs?: number;
  /** How long after the merge the revert watch looks for a revert. Default 14 days. */
  revertWatchMs?: number;
  /**
   * Phase 2 (P2-24): the connection preflight's rules. Absent: no attempt waits for a check,
   * exactly as before.
   */
  preflight?: PreflightRules;
  /**
   * Phase 2 (ADR-0015, P2-24): the directory, read from the projections of the transaction that
   * decides the command (the run domain and the directory domain run in one engine,
   * `composeDomains`). `view` returns undefined while the team has no directory, and then, as
   * when this is absent or the view's mode is `solo`, every identity check is Phase 1's.
   * `approvals` builds the approval policies over that same view, so eligibility, exclusions and
   * the proof are checked against it too; absent, `approvals` above is used as it is.
   */
  directory?: {
    view(views: Readonly<Record<string, unknown>>): DirectoryView | undefined;
    approvals?(directory: DirectoryView): ApprovalPolicies;
  };
  /**
   * Wave 4 (ADR-0019 §3): the team policy, read from the projections of the transaction that
   * decides the command (P2-47's policy domain, composed into the same engine). `view` answers
   * version 0 (or undefined) before the first policy. Absent (solo mode): no run's start checks
   * its pin.
   */
  teamPolicy?: {
    view(views: Readonly<Record<string, unknown>>): TeamPolicyView | undefined;
  };
  /**
   * Wave 4 (P2-40b): what the engine read of other runs for a spawned run before this command
   * (spawn.ts, `loadLineage`): how deep its lineage is, and where each run it depends on stands.
   * Undefined for a run it read nothing for; a run intake started needs none.
   */
  lineage?: { get(runId: string): Lineage | undefined };
};

/**
 * The approval policies, and what the engine uses beyond the contract when the implementation has
 * it: `escalation` resolves a timeout's `escalate_to` (@agentrail/approvals has it). Without it an
 * escalation goes to the approval's current roster.
 */
/** Kept as an alias: `escalation` is now part of the contract's `ApprovalPolicies`. */
export type EngineApprovalPolicies = ApprovalPolicies;

export type Refusal = { code: string; message: string };

export type Decision = { facts: Fact[] } | { refusal: Refusal };

/**
 * Core's lease rows as the transaction that decides a command read them (P2-F77, P2-R1 M7), by
 * lease key (`leaseStreamOf`: the run's stream, or a fanout branch's key): the lease that holds
 * the key at that transaction's clock, read as core's fence check reads it (its holder, epoch,
 * generation and current expiry), or undefined when none does: it ran out, reached its cap, was
 * released, or was never granted. The run's projection can't say this. It records a lease's
 * grant, never its renewals, and keeps an attempt `leased` after its worker stopped, until the
 * sweep reclaims it.
 */
export type LeaseRows = {
  get(
    key: string,
  ): { holder: string; epoch: number; generation: number; expires: number } | undefined;
};

/**
 * A fanout branch's command whose branch no longer held that lease by the time of the transaction
 * deciding it (P2-R3a H9, P2-R3d H3): the branch was canceled, reclaimed, or given to another
 * lease. Core has already checked the lease's own row in that transaction (its exact fence and its
 * current expiry, `fencedBy`); this is the run's half. Not an `ActionRefusal`: the run domain
 * aborts that transaction instead of recording a refusal (`LeaseLapsed`), so no receipt says it
 * was decided, and the dispatcher answers `stale_fence`.
 */
export const LEASE_LAPSED = "lease_lapsed";

/** Thrown by the run domain's `decide` for a `LEASE_LAPSED` refusal: its transaction is undone. */
export class LeaseLapsed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseLapsed";
  }
}

/**
 * A worker's report or note (an `agent_outcome`, a branch's `blackboard_append`) that this process
 * can't decide yet: the run's pinned configuration isn't loaded (its blob couldn't be read on a
 * cold engine, R3f M2). Not an `ActionRefusal` either: the run domain aborts the transaction
 * (`ConfigUnavailable`), so no receipt says it was decided, nothing is recorded and no head is
 * accepted, and the dispatcher answers `unavailable`, which the worker retries. A retry of one
 * already decided gets its first answer from its receipt, which core reads before deciding.
 */
export const CONFIG_UNAVAILABLE = "config_unavailable";

/** Thrown by the run domain's `decide` for a `CONFIG_UNAVAILABLE` refusal: its transaction is undone. */
export class ConfigUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigUnavailable";
  }
}

/**
 * A run's start whose config was compiled under a team policy that is no longer the
 * coordinator's (ADR-0019 §3): a `team_policy.set` landed between compiling and starting. Not
 * an `ActionRefusal`: the run domain undoes the transaction (`StalePolicy`), so no receipt is
 * written and nothing is recorded, and the engine answers `stale-policy`: the coordinator
 * compiles again under the policy it reads now and submits once more under the same key.
 */
export const STALE_POLICY = "stale_policy";

/** Thrown by the run domain's `decide` for a `STALE_POLICY` refusal: its transaction is undone. */
export class StalePolicy extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StalePolicy";
  }
}

export type RunTier = RiskTier;
