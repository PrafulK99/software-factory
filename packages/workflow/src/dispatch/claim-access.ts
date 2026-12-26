import type { NodeId, StageInstance } from "@agentrail/contracts";
import type { Fence, Json } from "@agentrail/core";
import type { StoreTransaction } from "@agentrail/store";
import type {
  AgentStageRequest,
  AttemptAccess,
  AttemptAssignment,
  LeaseGrant,
  LeaseId,
  Result,
  WorkerHello,
  WorkerRefusal,
} from "../contract.ts";
import { type AccessRecord, accessIn, grantedIn, updateIn } from "../dispatch-records.ts";
import {
  type AgentCurrent,
  AgentIOTimeout,
  type agentPool,
  buildRequest,
  errorText,
  type RequestBuildError,
} from "../dispatch-request.ts";
import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { leaseStreamOf, runStreamOfLease } from "../fanout.ts";
import { type AgentAttempt, agentAttempt, type RunView } from "../state.ts";
import { before, follow, openAccess } from "./access.ts";
import { close } from "./close.ts";
import { awhile, type DispatchContext, kick } from "./context.ts";
import { type Handover, handover, minLeft } from "./handover.ts";
import {
  confirmCapped,
  current,
  leaseIdOf,
  recordOutcome,
  runIn,
  takeBack,
  withdrawalCheck,
} from "./lease.ts";
import { fits, grantNow, heldAway, holderOf } from "./matching.ts";
import type { Confirmed } from "./options.ts";
import {
  notCoordinator,
  notTheRuns,
  ok,
  type Refused,
  ranOut,
  refuse,
  stale,
  tooSlow,
  unrecorded,
  writer,
} from "./refusals.ts";
import { keepPaths, releasePaths, reservePaths } from "./reservations.ts";
import { openSession } from "./sessions.ts";

/**
 * ADR-0018's hard cap: the attempt's time limit plus ten minutes, or six hours without one, as the
 * whole epoch millisecond core's lease takes (R2d N7). A fractional limit (`max_hours: 0.333333`
 * is 1,199,998.8 ms) is rounded down, never up, so the cap is never later than the limit allows;
 * a limit too large to add to the clock safely gives the latest safe millisecond, and one that
 * isn't a number at all (NaN, negative) counts as no time left, never as no limit.
 */
const hardCap = (from: number, request: AgentStageRequest) => {
  const minutes = request.limits.maxMinutes;
  const span =
    minutes === undefined
      ? 6 * 3_600_000
      : (minutes >= 0 ? Math.floor(minutes * 60_000) : 0) + 600_000;
  const at = Math.floor(from) + span;
  return Number.isSafeInteger(at) ? at : Number.MAX_SAFE_INTEGER;
};

/** The lease a handover is for. */
type Ours = { fence: Fence; leaseId: LeaseId; stage: StageInstance };

export const ours = (r: AccessRecord): Ours => ({
  fence: r.fence,
  leaseId: r.leaseId,
  stage: r.stage,
});

/**
 * A handover that hands nothing out (R1e). Lost authority (`not-authority` from a renewal, the
 * final commit, the log or a close) touches nothing more: the node that may write the store now
 * owns the cleanup. Only a refusal on this node's own authority cleans up: a lease whose fence
 * is gone (`stale`) closes what was opened for it, and the sweep records its stall; any other
 * (the deadline passed, too little was left, the grant went, the access failed, the attempt is
 * no longer the run's) is handed back, its release recorded before anything else, then the
 * lease closed (`close`: the record and the pool's slot first, core's lease released, and only
 * then the adapters), so the attempt is offered again at once. A release the log refuses (its
 * clock ahead, say) stops there, and is passed on (P2-F27): the lease runs out, and the sweep
 * records its stall.
 *
 * A replayed claim (`replay`) may be racing a worker that got the first answer after all, so its
 * hand-back is conditional (P2-20 blocker 1): first, in one transaction, the assignment is
 * checked still unclaimed and marked `handingBack` (`takeBack`), so no heartbeat takes it up
 * after; a heartbeat or a report that got there first leaves everything as it is.
 */
export async function abandon(
  context: DispatchContext,
  h: Handover,
  lease: Ours,
  how: { stale: true } | { why: "released" | "failed" | "canceled"; refusal: Refused },
  replay = false,
): Promise<Refused> {
  const { engine, core, records } = context;
  h.quiet();
  if (h.why === "authority") return notCoordinator();
  const lost = () => {
    h.end("authority");
    return notCoordinator();
  };
  const record = await records.get(lease.leaseId);
  let gone = "stale" in how;
  if (!gone && replay && record) {
    const back = await takeBack(context, record);
    if (back === "not-authority") return lost();
    if (back === "taken" || back === "closed")
      return stale(
        context,
        await records.get(lease.leaseId),
        back === "taken"
          ? "That claim was answered, and its lease renewed, before this retry: it isn't handed out again."
          : "The lease was closed before its assignment was handed out.",
      );
    gone = back === "stale";
  }
  if (gone || "stale" in how) {
    if (record) {
      if ((await close(context, record, "expired", { freed: h.free })) === "not-authority")
        return lost();
      return ranOut();
    }
    const gate = await writer(context, "This node no longer grants leases.");
    if (gate) {
      h.end("authority");
      return gate;
    }
    return ranOut();
  }
  const released = await engine.handle({
    key: `release:${lease.leaseId}`,
    stream: runStreamOfLease(lease.fence.stream),
    actor: SYSTEM.scheduler,
    body: { type: "lease_released", stage: lease.stage, leaseId: lease.leaseId },
  });
  if (!released.ok) {
    if (released.error === "not-authority") return lost();
    return unrecorded(context, released.error, "the attempt isn't handed back");
  }
  if (record) {
    const closing = await close(context, record, how.why, { release: true, freed: h.free });
    if (closing === "not-authority") return lost();
  } else {
    h.free();
    const given = await core.leases.release(lease.fence);
    if (!given.ok && given.error === "not-authority") return lost();
    kick(context);
  }
  return how.refusal;
}

/** A handover that ended early (`h.why`), cleaned up as `abandon` says. */
export const ended = (context: DispatchContext, h: Handover, lease: Ours, replay = false) =>
  abandon(
    context,
    h,
    lease,
    h.why === "stale" ? { stale: true } : { why: "released", refusal: tooSlow(context) },
    replay,
  );

/**
 * What the final commit checks beside the fence, in the same transaction (P2-F27): the lease's
 * record is open, the run's current attempt is the lease's (its stage, attempt and lease id:
 * not canceled, not released), and, for a replayed claim, no renewal has taken its assignment
 * up yet. Undefined: it may be handed out.
 */
const handable =
  (context: DispatchContext, record: AccessRecord, replay: boolean) =>
  async (tx: StoreTransaction): Promise<"closed" | "taken" | "canceled" | "held" | undefined> => {
    const r = await accessIn(tx, record.leaseId);
    if (!r || r.closed || r.handingBack) return "closed";
    if (replay && r.renewed) return "taken";
    if (!current(await runIn(tx, record.runId), record)) return "canceled";
    // The run held for another worker meanwhile (R3e N1), read in this transaction.
    const holder = await holderOf(context, record.runId, tx);
    return heldAway(holder, record.runId, record.worker, record.claimTarget) ? "held" : undefined;
  };

/**
 * The end of a handover (R1e, P2-F27). Writer authority and the fence are checked just before
 * the grants move (a fresh claim's lease is renewed; a replayed claim's keeps the time it has),
 * and each grant moved to the lease, every move confirmed; then the final commit: one store
 * transaction under writer authority that reads the lease (`confirm`: it never moves the
 * lease's expiry), checks the fence, and checks the run still holds the attempt and, for a
 * replay, that no renewal has taken the assignment up (`handable`). The assignment is handed
 * out only if, by the clock read once that answered, the deadline hasn't passed and the lease
 * and each grant, the broker's deadline among them, have at least a quarter of the TTL left;
 * it names the expiries confirmed. A refusal has been cleaned up (`abandon`), except where
 * another owns it: a lease closed meanwhile, or a replay whose assignment was taken up.
 */
export async function commit(
  context: DispatchContext,
  h: Handover,
  record: AccessRecord,
  opened: Confirmed,
  fresh: boolean,
): Promise<
  Result<{ lease: LeaseGrant; access: AttemptAccess; confirmed: Confirmed }, WorkerRefusal>
> {
  const { records, clock, ttl, heartbeatMs, yielded } = context;
  const lease = ours(record);
  const replay = !fresh;
  if (fresh ? !(await h.renew()) : !(await before(context, h, record)))
    return ended(context, h, lease, replay);
  const moved = await follow(context, h, record, opened);
  if (moved === undefined) return ended(context, h, lease, replay);
  if (!moved.ok)
    return abandon(
      context,
      h,
      lease,
      {
        why: "failed",
        refusal: refuse(
          "unavailable",
          `The attempt's access couldn't be moved with its lease: ${moved.error.message}`,
          { retryAfterMs: heartbeatMs },
        ),
      },
      replay,
    );
  h.quiet();
  const paths = moved.value.paths;
  const final = await h.step(() =>
    confirmCapped(
      context,
      record.fence,
      record.cap,
      async (tx) => {
        const no = await handable(context, record, !fresh)(tx);
        if (no !== undefined) return no;
        // The deadline its paths are confirmed for goes out with the assignment, and bounds
        // the lease's renewals from here (P2-F77, M2).
        if (paths)
          await updateIn(tx, record.leaseId, (r) => ({
            ...r,
            reservationUntil: Math.max(r.reservationUntil ?? 0, paths.expiresAt),
          }));
        return undefined;
      },
      // Core's limit, in the transaction that reads the lease for the hand-out (P2-F81): the
      // expiry it answers, and the fence it keeps, end with the paths.
      paths?.expiresAt,
    ),
  );
  if (final === undefined) return ended(context, h, lease, replay);
  if (!final.value.ok) {
    const refused = final.value;
    if (refused.error !== "refused") {
      h.end(refused.error === "not-authority" ? "authority" : "stale");
      return ended(context, h, lease, replay);
    }
    if (refused.reason === "canceled")
      return abandon(context, h, lease, { why: "canceled", refusal: notTheRuns() }, replay);
    // Held for another worker while this was prepared (R3e N1): handed back, so the attempt is
    // offered again at once, to the worker it is held for. A fresh claim gets no assignment
    // (`yielded`); a replay is told its lease was released.
    if (refused.reason === "held") {
      const refusal = refuse(
        "stale_fence",
        "The run is held for another worker: this assignment isn't handed out.",
        { reason: "released" },
      );
      yielded.add(refusal);
      return abandon(context, h, lease, { why: "released", refusal }, replay);
    }
    // Someone else's to clean up: whoever closed the lease, or the worker that renewed it.
    return stale(
      context,
      await records.get(record.leaseId),
      refused.reason === "taken"
        ? "That claim was answered, and its lease renewed, before this retry: it isn't handed out again."
        : "The lease was closed before its assignment was handed out.",
    );
  }
  const now = clock();
  const c = moved.value;
  // The lease's deadline as the worker is given it: core's, which is within its reservation's
  // (P2-F77, M2; P2-F81).
  const expiresAt = Math.min(
    final.value.lease.expires,
    c.paths?.expiresAt ?? Number.POSITIVE_INFINITY,
  );
  if (final.value.lease.expires <= now) {
    h.end("stale");
    return ended(context, h, lease, replay);
  }
  const ends = [
    expiresAt,
    c.git?.expiresAt,
    c.model?.expiresAt,
    c.dataPlane?.expiresAt,
    c.broker?.expiresAt,
  ];
  const left = Math.min(...ends.filter((t): t is number => t !== undefined)) - now;
  if (left < minLeft(context, record))
    return abandon(
      context,
      h,
      lease,
      {
        why: "released",
        refusal: refuse(
          "unavailable",
          `Only ${left} ms of the lease would be left when its assignment was handed out.`,
          { retryAfterMs: heartbeatMs },
        ),
      },
      replay,
    );
  return ok({
    lease: {
      leaseId: record.leaseId,
      ...(record.request.loopBranch && { loopBranch: record.request.loopBranch }),
      fence: record.fence,
      expiresAt,
      ttlMs: ttl,
      remainingMs: left,
      heartbeatMs,
    },
    access: {
      ...(c.git ? { git: c.git } : {}),
      ...(c.model ? { model: { token: c.model.token, expiresAt: c.model.expiresAt } } : {}),
    },
    confirmed: c,
  });
}

/**
 * As in Phase 1: an attempt whose request can't be built fails, and may be retried. A failure
 * the log refuses (its clock ahead, say) stops there, and is passed on (P2-F27): core's lease
 * is left to run out, and the sweep records the stall.
 */
async function failRequest(
  context: DispatchContext,
  h: Handover,
  lease: Ours,
  error: RequestBuildError,
): Promise<Refused | undefined> {
  const { core, onError } = context;
  h.quiet();
  // A request that can't be built is retried, unless its builder says retrying can't help: a
  // resolved profile that doesn't match its lock (`lock_mismatch`) ends the attempt before any
  // sandbox starts (ADR-0019 §7).
  const { retryable = true, ...info } = error;
  const outcome = { kind: "failed", error: info, retryable, usage: { costUsd: 0 } };
  const recorded = await recordOutcome(
    context,
    {
      key: `outcome:${lease.leaseId}`,
      stream: runStreamOfLease(lease.fence.stream),
      actor: SYSTEM.scheduler,
      body: {
        type: "agent_outcome",
        stage: lease.stage,
        leaseId: lease.leaseId,
        outcome,
      } as unknown as Json,
    },
    lease.fence,
  );
  if (!recorded.ok) {
    if (recorded.error === "not-authority") {
      h.end("authority");
      return notCoordinator();
    }
    onError(new Error(`outcome for ${lease.leaseId} not recorded: ${recorded.error}`));
    // The lease ran out meanwhile: nothing is ours to release, and the sweep records the stall.
    if (recorded.error === "stale-fence") return undefined;
    return unrecorded(context, recorded.error, "the attempt's failure isn't recorded");
  }
  await core.leases.release(lease.fence);
  return undefined;
}

/**
 * Prepares the request under its own deadline. The grant re-check (H8), access setup and final
 * commit then share the handover deadline. The lease renews throughout both phases. `free`
 * releases the pool's slot the claim reserved.
 */
export async function grantAttempt(
  context: DispatchContext,
  worker: NodeId,
  said: { hello: WorkerHello; pools: readonly string[] },
  claimId: string,
  target: string | undefined,
  v: RunView,
  cur: AgentCurrent,
  spec: ReturnType<typeof agentPool>,
  free: () => void,
): Promise<Result<AttemptAssignment, WorkerRefusal> | undefined> {
  const {
    options,
    engine,
    core,
    clock,
    ttl,
    heartbeatMs,
    access,
    requestPrepareMs,
    handedOut,
    yielded,
  } = context;
  const pool = spec.name;
  const stream = runStream(v.runId);
  // A fanout branch's lease is its own, under its own key (P2-37); its events are the run's.
  const leaseStream = leaseStreamOf(v.runId, cur.stage);
  const claimed = await core.leases.claim(
    leaseStream,
    worker,
    ttl,
    withdrawalCheck(context, leaseStream),
  );
  if (!claimed.ok) return claimed.error === "not-authority" ? notCoordinator() : undefined;
  const lease = claimed.lease;
  const fence: Fence = {
    stream: leaseStream,
    holder: lease.holder,
    epoch: lease.epoch,
    generation: lease.generation,
  };
  const leaseId = leaseIdOf(v.runId, cur.stage, fence);
  // A partitioned fanout's branch takes its partition's paths before its lease is recorded
  // (P2-40b): found in someone else's hands, the lease goes back and nothing but the conflict
  // is recorded.
  const paths = await reservePaths(context, v, cur.stage, leaseId);
  if (!paths.ok) {
    const given = await core.leases.release(fence);
    if (!given.ok && given.error === "not-authority") return notCoordinator();
    return paths.refusal;
  }
  const held = paths.held;
  /** Whether the lease's record names the reservation, so its close releases it. */
  let recorded = false;
  const h = handover(
    context,
    fence,
    lease.expires,
    requestPrepareMs,
    free,
    held ? { until: paths.until, keep: () => keepPaths(context, held) } : undefined,
  );
  try {
    const granted = await engine.handle({
      key: `lease:${leaseId}`,
      stream,
      actor: SYSTEM.scheduler,
      body: {
        type: "lease_granted",
        stage: cur.stage,
        leaseId,
        epoch: lease.epoch,
        worker,
        expiresAt: lease.expires,
        // lease.granted requires at least one second.
        heartbeatSeconds: Math.max(1, Math.round(heartbeatMs / 1000)),
      },
    });
    if (!granted.ok || granted.ids.length === 0) {
      h.quiet();
      if (!granted.ok && granted.error === "not-authority") return notCoordinator();
      await core.leases.release(fence);
      return undefined;
    }
    const fresh = (await engine.view(v.runId)) ?? v;
    const attempt: AgentAttempt = agentAttempt(fresh, cur.stage) ?? cur;
    const it: Ours = { fence, leaseId, stage: attempt.stage };
    options.onPreparing?.(worker);
    let built: Result<AgentStageRequest, RequestBuildError> | undefined;
    try {
      built = (
        await h.step(() =>
          buildRequest(
            engine,
            options.resolveRepo,
            fresh,
            attempt,
            h.signal,
            options.requestOptions,
          ),
        )
      )?.value;
    } catch (error) {
      built = {
        ok: false,
        error: {
          code: error instanceof AgentIOTimeout ? error.code : "request_failed",
          message: errorText(error),
        },
      };
    }
    if (built === undefined || !h.startHandover()) {
      if (h.why === "authority") return notCoordinator();
      // The lease ran out meanwhile: nothing of this attempt is the run's; the sweep reclaims it.
      if (h.why === "stale") return undefined;
      const error = {
        code: "request_timeout",
        message: `The attempt's request wasn't prepared within ${requestPrepareMs} ms.`,
      };
      return (
        (await failRequest(context, h, it, error)) ??
        refuse("unavailable", error.message, { retryAfterMs: heartbeatMs })
      );
    }
    // Asked once more before anything is handed out (H8): the grant may have gone while the
    // request was prepared. The attempt is offered again at once.
    const still = await h.step(() => grantNow(context, worker));
    if (still === undefined) return ended(context, h, it);
    // The head as the request carries it, whatever the source (#380): `spec.prHead` is only the
    // early guess from the work item, and a worker that ignores the head would review the base.
    const needed = built.ok && built.value.repo.head ? { ...spec, prHead: true as const } : spec;
    if (!still.value.ok || !fits(still.value.value, said, needed))
      return abandon(context, h, it, {
        why: "released",
        refusal: !still.value.ok
          ? still.value
          : fits(still.value.value, said, spec)
            ? refuse("not_allowed", `${worker} does not check out a pull request head.`)
            : refuse("not_allowed", `${worker}'s grant no longer allows pool ${pool}.`),
      });
    const grant = still.value.value;
    if (!built.ok) return failRequest(context, h, it, built.error);
    // The fence before anything is opened: the grant check may have outlasted the lease.
    if (!(await h.renew())) return ended(context, h, it);
    const request = built.value;
    const now = clock();
    const record: AccessRecord = {
      leaseId,
      fence,
      worker,
      claimId,
      claimTarget: target ?? null,
      runId: v.runId,
      stage: attempt.stage,
      pool,
      request,
      grantedAt: now,
      cap: hardCap(now, request),
      trusted: grant.trusted,
      renewed: false,
      broker: access.broker !== undefined,
      // Its paths, and the deadline they are confirmed for so far: no renewal passes the last
      // one the context domain confirmed (P2-F77, M2).
      ...(held ? { reservation: held, reservationUntil: h.pathsUntil ?? 0 } : {}),
    };
    // The record, and core's lease bounded by the cap it names, in one transaction under writer
    // authority and the fence (P2-F38): a lease claimed for longer than its attempt may run
    // ends at the cap from here on, whatever renews or confirms it. And by the deadline its
    // paths are confirmed for (P2-F81), before any access is opened at the lease's expiry.
    const bounded = await confirmCapped(
      context,
      fence,
      record.cap,
      async (tx) => {
        await grantedIn(tx, record);
        return undefined;
      },
      h.pathsUntil,
    );
    if (!bounded.ok) {
      h.end(bounded.error === "not-authority" ? "authority" : "stale");
      return ended(context, h, it);
    }
    recorded = true;
    h.capAt(record.cap);
    const opened = await openAccess(context, record, grant, h);
    if (opened === undefined) return ended(context, h, it);
    if (!opened.ok)
      return abandon(context, h, it, {
        why: "failed",
        refusal: refuse(
          "unavailable",
          `The attempt's access couldn't be granted: ${opened.error.message}`,
          { retryAfterMs: heartbeatMs },
        ),
      });
    // The reservation is confirmed as far as the handover's renewals took it; the commit renews
    // it once more with the lease, as it moves each grant.
    const confirmed: Confirmed = held
      ? { ...opened.value, paths: { expiresAt: h.pathsUntil ?? 0 } }
      : opened.value;
    const done = await commit(context, h, record, confirmed, true);
    // A hold placed while this was prepared took the attempt (R3e N1): this claim gets none.
    if (!done.ok) return yielded.has(done) ? undefined : done;
    handedOut.set(leaseId, done.value.confirmed);
    await openSession(context, record);
    return ok({ claimId, lease: done.value.lease, request, access: done.value.access });
  } finally {
    h.done();
    // No record names it, so no close will free it: the grant ended before one was written.
    if (held && !recorded) await awhile(context, releasePaths(context, held, "not_granted"));
  }
}
