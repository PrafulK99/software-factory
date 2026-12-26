/**
 * Work intake (Milestone 1b): issues and schedules that start agent runs, through
 * `Coordinator.submitWorkItem`, with every observation recorded through `recordIntake`.
 *
 * Issues: per repository, one walk of `GET /repos/{repo}/issues` sorted by update time. The first
 * walk lists open issues; later walks list every issue updated since the cursor (`since`), so a
 * quiet repository costs one conditional request (ETag, 304) per poll. Pull requests in the list
 * are skipped: the PR poller handles them. An observation is a new state of an issue (state,
 * labels or assignees changed, or first seen); each one is recorded once, with its outcome:
 *
 * - `ignored`: no source matched (`label_missing`, `not_assigned`, `not_labeled_or_assigned`,
 *   `not_newly_opened`, `no_source_matched`, `when_false`), the issue is closed (`issue_closed`),
 *   or the requester is a bot and the source ignores bots (`requester_is_bot`).
 * - `rejected`: the requester's role is below `requester_roles` (`requester_not_admitted`), or no
 *   labelled/assigned event names a requester (`requester_unknown`).
 * - `matched`: a work item was submitted (`label_matched`, `assigned_to_bot`, `issue_opened`).
 * - `duplicate`: the issue's dedupe key already has a work item (`already_submitted` when this
 *   intake submitted it, `dedupe_key_exists` when the coordinator says so).
 *
 * The requester is whoever applied the matching label or made the assignment (the issue events
 * API), not the issue's author: that person asked the factory to act. For `github.issue_opened`,
 * opening the issue is the request, so it is the author.
 *
 * A `github.issue_opened` source decides once per issue, on its first observation, and only for
 * issues created after the source was first seen in that repository. A later edit, label or
 * reopening is not a new issue.
 *
 * Schedules: each `schedule.cron` source fires at its due times (UTC). A new source starts from
 * the time it is first seen. After downtime, only the latest missed due time fires (catch-up at
 * most once); the skipped ones are recorded as one `ignored` event (`missed_due_time`).
 *
 * Restarts: delivery ids are deterministic (an issue's observation number and fingerprint; a
 * schedule's due time), the cursor marks a delivery as pending before it is submitted, and the
 * coordinator dedupes by key, so a crash at any point neither drops an observation nor starts a
 * second run. Failures retry with backoff, up to three attempts per observation, like the PR
 * poller's verifications.
 */
import { createHash } from "node:crypto";
import type { Admission, IntakeEventReceivedPayload, Principal } from "@agentrail/contracts";
import type { Coordinator, DirectoryView, WorkItemRequest } from "@agentrail/workflow";
import { nextDue, previousDue } from "./cron.ts";
import { renderDedupeKey } from "./dedupe.ts";
import type { Head, Page } from "./github.ts";
import {
  findRequester,
  type Get,
  type Issue,
  type Login,
  parseIssue,
  permissionRank,
} from "./issues.ts";
import {
  CRON_TYPE,
  type CronSource,
  compileWorkSources,
  ISSUE_OPENED,
  type IssueSource,
  PR_OPENED,
  type PullSource,
  ROLES,
  type Role,
  type WorkSourceConfig,
  type WorkSources,
} from "./sources.ts";

const maxFailures = 3;

export type CelEvaluator = (
  expression: string,
  bindings: Record<string, unknown>,
) => { ok: true; value: unknown } | { ok: false; error: string };

export type RejectionNotice = {
  deliveryId: string;
  repo: string;
  number: number;
  url: string;
  /** Absent when no requester could be found. */
  requester?: string;
  reason: string;
  sourceType: string;
  sourceId?: string;
  /** The lowest role the source admits. Absent from a notice an earlier release saved. */
  requiredRole?: Role;
};

type IssueRequesterDirectory = Pick<DirectoryView, "resolve" | "user">;

export interface WorkIntakeOptions {
  coordinator: Pick<Coordinator, "submitWorkItem" | "recordIntake">;
  /** `intake.sources` (and workflows' own sources, with `workflow` set). Other types are skipped. */
  sources: readonly WorkSourceConfig[];
  /** `intake.admission`: the defaults under each source's own admission. */
  admission?: Admission;
  /** Repositories for issue sources without `filter.repos`. */
  repos?: readonly string[];
  /** The factory's bot login: the default assignee for `github.issue_assigned` and `github.issue`. */
  botLogin?: string;
  /** Reads the current directory to resolve a human issue actor with a stable GitHub ID. */
  requesterDirectory?: () => IssueRequesterDirectory | Promise<IssueRequesterDirectory>;
  /** Evaluates `when` expressions and `{{ }}` dedupe-key templates. Without it, they are errors. */
  cel?: CelEvaluator;
  /**
   * Called for a rejection when the source's `on_rejected` is `notify_requester`, after it is
   * recorded. `deliveryId` keys the notification, so a retried call can be deduplicated.
   */
  notifyRejected?: (notice: RejectionNotice) => Promise<void>;
}

interface IssuePage {
  etag: string | null;
  next: string | null;
  /** The latest `updated_at` on the page. */
  updated: string | null;
}
interface Failure {
  failures: number;
  retryAt: number;
  lastError: string;
}
/** How long the cursor keeps a closed pull request, so a reopen at a new head is a later head. */
const CLOSED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface TrackedIssue {
  /** The last observation handled, recorded or given up on. */
  fingerprint: string | null;
  /** Observations handled so far; part of the next delivery id. */
  seq: number;
  /** Work items submitted for this issue, by dedupe key. */
  submitted: Record<string, string>;
  /** A delivery that may have reached the coordinator before a crash. */
  pending?: string;
  /** The exact requester sent with the pending delivery, even if a binding changes on retry. */
  pendingRequester?: Principal;
  /** The pending delivery's dedupe key, for `github.issue_opened`: an edit must not change it. */
  pendingKey?: string;
  failing?: Failure & { fingerprint: string };
}
interface IssueRepoCursor {
  /** ISO time: list issues updated since. Null until the first complete walk. */
  since: string | null;
  pages: Record<string, IssuePage>;
  tracked: Record<number, TrackedIssue>;
  /** When each `github.issue_opened` source was first seen here (ms, GitHub's clock), by key. */
  openedSince?: Record<string, number>;
}
interface TrackedPull {
  /** When this entry began (ms); part of every delivery id. */
  since: number;
  /** The last observation handled, recorded or given up on. */
  fingerprint: string | null;
  /** Observations handled so far; part of the next delivery id. */
  seq: number;
  /** The head SHA that reached a decision, or null: nothing decided yet. */
  evaluated: string | null;
  /** The last head that passed the skips, taken or not: what a later head is synchronized from. */
  known: string | null;
  /** Work items submitted for this pull request, by dedupe key. */
  submitted: Record<string, string>;
  pending?: string;
  pendingRequester?: Principal;
  /** The pending delivery's dedupe key and its head: a moved base must not change it for that head. */
  pendingKey?: { key: string; head: string };
  /**
   * A head the coordinator accepted whose record is still owed. Until a head is decided, it
   * stands in for both: `opened` is spent on it, and a later head is synchronized from it.
   */
  taken?: string;
  /** When a complete listing first lacked this pull request (ms); cleared when it is listed again. */
  closedAt?: number;
  failing?: Failure & { fingerprint: string };
}
interface PullRepoCursor {
  /** Page cache, for a repository the verifier does not list. */
  pages: Record<string, Page>;
  /** One entry per open pull request, kept for `CLOSED_RETENTION_MS` after it leaves the open list. */
  tracked: Record<number, TrackedPull>;
  /** When each `github.pull_request_opened` source was first seen here (ms), by key. */
  openedSince?: Record<string, number>;
}
interface CronCursor {
  /** The last due time handled (ms), or when the source was first seen. */
  last: number;
  pending?: string;
  failing?: Failure & { due: number };
}
export interface WorkCursor {
  issues: Record<string, IssueRepoCursor>;
  /** Absent in cursors written before pull request intake. */
  pulls?: Record<string, PullRepoCursor>;
  cron: Record<string, CronCursor>;
}

export const emptyWorkCursor = (): WorkCursor => ({ issues: {}, pulls: {}, cron: {} });

/** Compiles the sources or throws one error naming every bad source (a configuration error). */
export function workSources(options: WorkIntakeOptions): WorkSources {
  const compiled = compileWorkSources({
    sources: options.sources,
    ...(options.admission ? { admission: options.admission } : {}),
    ...(options.repos ? { repos: options.repos } : {}),
    ...(options.botLogin ? { botLogin: options.botLogin } : {}),
    cel: options.cel !== undefined,
  });
  if (!compiled.ok) throw Error(`Invalid intake sources: ${compiled.error.join("; ")}`);
  return compiled.value;
}

export interface WorkIntakeDeps {
  options: WorkIntakeOptions;
  sources: WorkSources;
  host: string;
  get: Get;
  /**
   * The open pull request pages of a repository, or undefined when this scan has none. A lister
   * that walks GitHub itself keeps its ETag cache in `own.pages`.
   */
  listPulls?(
    repo: string,
    own: { pages: Record<string, Page> },
  ): Promise<Record<string, Page> | undefined>;
  cursor: WorkCursor;
  save(): void;
  throttled(): boolean;
  now(): number;
  signal: AbortSignal;
  onError(message: string): void;
}

const hex = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const compact = (ms: number) => isoSeconds(ms).replace(/[-:]/g, "").replace(/00Z$/, "Z");
const clean = (message: string) => message.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 500);
const later = (a: string | null, b: string | null) =>
  a === null ? b : b === null ? a : Date.parse(b) > Date.parse(a) ? b : a;

export function workIntake(deps: WorkIntakeDeps) {
  const { options, sources, cursor, host } = deps;
  const coordinator = options.coordinator;

  async function record(payload: IntakeEventReceivedPayload) {
    const result = await coordinator.recordIntake(payload);
    if (!result.ok) throw Error(`recordIntake: ${result.error.message}`);
  }
  async function submit(request: WorkItemRequest) {
    const result = await coordinator.submitWorkItem(request);
    if (!result.ok) throw Error(`submitWorkItem: ${result.error.message}`);
    return result.value;
  }
  function cel(expression: string, bindings: Record<string, unknown>): unknown {
    if (!options.cel) throw Error("no CEL evaluator");
    const result = options.cel(expression, bindings);
    if (!result.ok) throw Error(`CEL ${JSON.stringify(expression)}: ${result.error}`);
    return result.value;
  }
  function render(template: string, bindings: Record<string, unknown>): string {
    return renderDedupeKey(template, (expression) => cel(expression, bindings));
  }
  function passes(source: { when?: string }, bindings: Record<string, unknown>): boolean {
    return source.when === undefined || cel(source.when, bindings) === true;
  }
  /**
   * Counts a failed attempt. `undefined` when it was not the item's fault (shutdown, a rate
   * limit); otherwise the next failure state, or `gaveUp` after the last allowed attempt.
   */
  function fail(previous: Failure | undefined, error: unknown, what: string) {
    if (deps.signal.aborted || deps.throttled()) return undefined;
    const failures = (previous?.failures ?? 0) + 1;
    const lastError = clean(error instanceof Error ? error.message : "Unknown intake failure");
    const gaveUp = failures >= maxFailures;
    deps.onError(
      `Intake failed for ${what}: ${lastError}${gaveUp ? " (automatic retries stopped)" : ""}`,
    );
    const next: Failure = {
      failures,
      lastError,
      retryAt: deps.now() + 1000 * 2 ** Math.min(failures - 1, 4),
    };
    return { gaveUp, next };
  }

  // ─── Issues ─────────────────────────────────────────────────────────────────────────────────

  function issueBindings(source: IssueSource, repo: string, issue: Issue, requester?: Login) {
    return {
      work: {
        source: source.type,
        requester: requester?.login ?? "",
        repo,
        labels: issue.labels,
        params: {},
      },
      issue: {
        number: issue.number,
        title: issue.title,
        url: issue.url,
        author: issue.author.login,
        state: issue.state,
      },
      event: { type: source.type, source: source.id ?? source.key },
    };
  }

  function matchIssue(
    source: IssueSource,
    issue: Issue,
    tracked: TrackedIssue,
    openedSince: Record<string, number>,
  ): { hit?: string; miss?: string } {
    if (source.type === ISSUE_OPENED) {
      const since = openedSince[source.key] ?? Number.POSITIVE_INFINITY;
      return tracked.seq === 0 && Date.parse(issue.createdAt ?? "") > since
        ? { hit: "issue_opened" }
        : { miss: "not_newly_opened" };
    }
    const labels = new Set(issue.labels.map((l) => l.toLowerCase()));
    if (source.labels.some((l) => labels.has(l.toLowerCase()))) return { hit: "label_matched" };
    const assignee = source.assignee?.toLowerCase();
    if (assignee && issue.assignees.some((a) => a.toLowerCase() === assignee))
      return { hit: "assigned_to_bot" };
    if (source.labels.length && assignee) return { miss: "not_labeled_or_assigned" };
    return { miss: source.labels.length ? "label_missing" : "not_assigned" };
  }

  async function issuePrincipal({ login, id, bot }: Login): Promise<Principal | undefined> {
    if (bot || id === undefined) return undefined;
    const directory = await options.requesterDirectory?.();
    if (!directory) return undefined;
    const principal = directory.resolve({ kind: "github", login, id });
    if (principal.kind !== "user") return undefined;
    // The directory can resolve login-only bindings, but requester attribution needs the account ID.
    const user = directory.user(principal.id);
    return user?.identities.some((binding) => binding.kind === "github" && binding.id === id)
      ? principal
      : undefined;
  }

  /** Decides one observation and records it. Throws on a failure worth retrying. */
  async function handleIssue(
    repo: string,
    issue: Issue,
    tracked: TrackedIssue,
    deliveryId: string,
    openedSince: Record<string, number>,
  ) {
    const externalId = `${repo}#${issue.number}`;
    const candidates = sources.issues.filter((s) => s.repos.includes(repo));
    let source: IssueSource | undefined;
    let reason = "no_source_matched";
    const misses = new Set<string>();
    for (const candidate of candidates) {
      const { hit, miss } = matchIssue(candidate, issue, tracked, openedSince);
      if (hit && passes(candidate, issueBindings(candidate, repo, issue))) {
        source = candidate;
        reason = hit;
        break;
      }
      misses.add(miss ?? "when_false");
    }
    // Without a match, the event names the only candidate source, or the issue type generally.
    const base = (
      s: IssueSource | undefined = candidates.length === 1 ? candidates[0] : undefined,
    ) => ({
      deliveryId,
      sourceType: s?.type ?? "github.issue",
      ...(s?.id ? { sourceId: s.id } : {}),
      externalId,
    });
    if (!source) {
      if (misses.size === 1) reason = [...misses][0] as string;
      await record({ ...base(undefined), outcome: "ignored", reason });
      return;
    }
    if (issue.state === "closed") {
      await record({ ...base(source), outcome: "ignored", reason: "issue_closed" });
      return;
    }
    const admission = source.admission;
    const reject = async (why: string, requester?: string) => {
      await record({ ...base(source), outcome: "rejected", reason: why });
      if (admission.onRejected !== "notify_requester" || !options.notifyRejected) return;
      try {
        await options.notifyRejected({
          deliveryId,
          repo,
          number: issue.number,
          url: issue.url,
          reason: why,
          sourceType: source.type,
          requiredRole: ROLES[admission.minRank] as Role,
          ...(requester ? { requester } : {}),
          ...(source.id ? { sourceId: source.id } : {}),
        });
      } catch {
        deps.onError(`Could not notify the requester of ${externalId}`);
      }
    };
    const opened = source.type === ISSUE_OPENED;
    const requester = opened ? issue.author : await findRequester(deps.get, repo, issue, source);
    if (!requester) return reject("requester_unknown");
    if (requester.bot && admission.ignoreBots) {
      await record({ ...base(source), outcome: "ignored", reason: "requester_is_bot" });
      return;
    }
    const rank = await permissionRank(deps.get, repo, requester.login, requester.id);
    if (rank === undefined || rank < admission.minRank)
      return reject("requester_not_admitted", requester.login);

    const dedupeKey =
      (opened ? tracked.pendingKey : undefined) ??
      (admission.dedupeKey
        ? render(admission.dedupeKey, issueBindings(source, repo, issue, requester))
        : `${host}/${externalId}`);
    const known = tracked.submitted[dedupeKey];
    const matched = { workflow: source.workflowName };
    if (known) {
      await record({
        ...base(source),
        ...matched,
        outcome: "duplicate",
        reason: "already_submitted",
        workItemId: known,
      });
      return;
    }
    const fallback: Principal = {
      kind: requester.bot ? "bot" : "user",
      id: requester.login,
      displayName: requester.login,
    };
    // Retrying with the saved key resumes that delivery, though an edit since gave it a new ID.
    const resumed = tracked.pending === deliveryId || (opened && tracked.pendingKey !== undefined);
    // Cursors written before directory lookup have only the pending delivery ID.
    const principal =
      (resumed ? tracked.pendingRequester : await issuePrincipal(requester)) ?? fallback;
    tracked.pending = deliveryId;
    tracked.pendingRequester = principal;
    if (opened) tracked.pendingKey = dedupeKey;
    deps.save();
    const accepted = await submit({
      source: { type: source.type, externalId, url: issue.url, deliveryId },
      title: issue.title,
      ...(issue.body ? { body: issue.body } : {}),
      requester: principal,
      repo,
      labels: issue.labels,
      workflow: source.workflow,
      dedupeKey,
    });
    // A delivery this intake submitted before a crash comes back as a duplicate: it is ours.
    const ours = !accepted.duplicate || resumed;
    await record({
      ...base(source),
      ...matched,
      outcome: ours ? "matched" : "duplicate",
      reason: ours ? reason : "dedupe_key_exists",
      workItemId: accepted.workItemId,
    });
    tracked.submitted[dedupeKey] = accepted.workItemId;
  }

  /** True when the observation is handled (or given up on); false to retry later. */
  async function observeIssue(repo: string, repoCursor: IssueRepoCursor, issue: Issue) {
    repoCursor.tracked[issue.number] ??= {
      fingerprint: null,
      seq: 0,
      submitted: {},
    };
    const tracked = repoCursor.tracked[issue.number] as TrackedIssue;
    if (tracked.fingerprint === issue.fingerprint) return true;
    const failing =
      tracked.failing?.fingerprint === issue.fingerprint ? tracked.failing : undefined;
    if (failing && failing.retryAt > deps.now()) return false;
    const deliveryId = `issue.${hex([host, repo, issue.number, tracked.seq, issue.fingerprint]).slice(0, 40)}`;
    try {
      await handleIssue(repo, issue, tracked, deliveryId, repoCursor.openedSince ?? {});
    } catch (error) {
      const counted = fail(failing, error, `${repo}#${issue.number}`);
      if (!counted) return false;
      if (!counted.gaveUp) {
        tracked.failing = { ...counted.next, fingerprint: issue.fingerprint };
        return false;
      }
    }
    tracked.fingerprint = issue.fingerprint;
    tracked.seq++;
    delete tracked.pending;
    delete tracked.pendingRequester;
    delete tracked.pendingKey;
    delete tracked.failing;
    return true;
  }

  const openedIn = (repo: string) =>
    sources.issues.filter((s) => s.type === ISSUE_OPENED && s.repos.includes(repo));

  /**
   * A new `github.issue_opened` source counts from the first list it sees, by GitHub's clock.
   * Saved at once: after a crash, a later time would miss the issues opened in between.
   */
  function startOpened(repo: string, repoCursor: IssueRepoCursor, response: Response) {
    for (const { key } of openedIn(repo)) {
      repoCursor.openedSince ??= {};
      if (Object.hasOwn(repoCursor.openedSince, key)) continue;
      repoCursor.openedSince[key] = Date.parse(response.headers.get("date") ?? "") || deps.now();
      deps.save();
    }
  }

  async function walk(repo: string, repoCursor: IssueRepoCursor) {
    const query = repoCursor.since
      ? `state=all&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(repoCursor.since)}`
      : "state=open&sort=updated&direction=asc&per_page=100";
    let path: string | null = `repos/${repo}/issues?${query}`;
    const pages: Record<string, IssuePage> = {};
    let complete = true;
    let latest: string | null = null;
    while (path) {
      if (Object.hasOwn(pages, path)) throw Error("Circular GitHub pagination");
      const cached: IssuePage | undefined = repoCursor.pages[path];
      const response = await deps.get(path, cached?.etag);
      startOpened(repo, repoCursor, response);
      const nextLink = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      const next = nextLink ?? null;
      let page: IssuePage;
      if (response.status === 304) {
        if (!cached) throw Error("Unexpected GitHub 304");
        page = { ...cached, next: response.headers.has("link") ? next : cached.next };
      } else {
        const data: unknown = await response.json();
        if (!Array.isArray(data)) throw Error("Invalid issue list");
        let done = true;
        let updated: string | null = null;
        for (const raw of data) {
          if (deps.signal.aborted) return;
          let issue: Issue | undefined;
          try {
            issue = parseIssue(raw);
          } catch {
            const id = Number.isSafeInteger(raw?.number) ? `#${raw.number}` : "";
            deps.onError(`Skipping malformed issue in ${repo}${id}`);
            continue;
          }
          if (!issue) continue; // a pull request
          updated = later(updated, issue.updatedAt);
          if (!(await observeIssue(repo, repoCursor, issue))) done = false;
        }
        complete &&= done;
        // A page with an unhandled observation is fetched again in full next time.
        page = { etag: done ? response.headers.get("etag") : null, next, updated };
      }
      pages[path] = page;
      latest = later(latest, page.updated);
      path = page.next;
    }
    repoCursor.pages = pages;
    // Back off a second: `since` must not skip an issue updated in the same second.
    if (complete && latest) repoCursor.since = isoSeconds(Date.parse(latest) - 1000);
  }

  async function scanIssues() {
    const repos = [...new Set(sources.issues.flatMap((s) => s.repos))];
    // A source taken out of the configuration and added back later counts from then.
    for (const [repo, { openedSince = {} }] of Object.entries(cursor.issues)) {
      const current = new Set(openedIn(repo).map((s) => s.key));
      for (const key of Object.keys(openedSince)) {
        if (current.has(key)) continue;
        delete openedSince[key];
        deps.save();
      }
    }
    for (const repo of repos) {
      if (deps.signal.aborted || deps.throttled()) break;
      cursor.issues[repo] ??= { since: null, pages: {}, tracked: {} };
      const repoCursor = cursor.issues[repo];
      try {
        await walk(repo, repoCursor);
      } catch {
        if (!deps.signal.aborted) deps.onError(`Could not list issues for ${repo}`);
      }
      deps.save();
    }
  }

  // ─── Pull requests ──────────────────────────────────────────────────────────────────────────

  /** What a decision left behind, for the caller to keep when it gives up on the observation. */
  interface PullOutcome {
    /** The head passed the skips. */
    passed: boolean;
    /** A work item was accepted. */
    submitted?: { key: string; id: string };
    /** The head is not current any more: nothing was decided, try again next poll. */
    stale?: boolean;
  }

  /** Decides one observation of a pull request and records it. Throws on a failure to retry. */
  async function handlePull(
    repo: string,
    head: Head,
    tracked: TrackedPull,
    deliveryId: string,
    openedSince: Record<string, number>,
    outcome: PullOutcome,
  ) {
    const pr = head.pr as NonNullable<Head["pr"]>;
    const externalId = `${repo}#${head.number}`;
    const isFork = pr.headRepo === null || pr.headRepo.toLowerCase() !== repo;
    const params = {
      pr_number: head.number,
      base_ref: head.baseRef,
      base_sha: head.baseSha,
      head_ref: pr.headRef,
      head_sha: head.sha,
      is_fork: isFork,
      draft: pr.draft,
    };
    const bindings = (source: PullSource, requester?: Login) => ({
      work: {
        source: source.type,
        requester: requester?.login ?? "",
        repo,
        labels: pr.labels,
        params,
      },
      pull_request: {
        number: head.number,
        title: pr.title,
        url: pr.url,
        labels: pr.labels,
        author: pr.author.login,
        draft: pr.draft,
        base_ref: head.baseRef,
        base_sha: head.baseSha,
        head_ref: pr.headRef,
        head_sha: head.sha,
        is_fork: isFork,
      },
      event: { type: source.type, source: source.id ?? source.key },
    });
    const candidates = sources.pulls.filter((s) => s.repos.includes(repo));
    const base = (
      s: PullSource | undefined = candidates.length === 1 ? candidates[0] : undefined,
    ) => ({
      deliveryId,
      sourceType: s?.type ?? PR_OPENED,
      ...(s?.id ? { sourceId: s.id } : {}),
      externalId,
    });
    const ignore = (reason: string) => record({ ...base(undefined), outcome: "ignored", reason });
    // The factory's own pull requests must not start work again. Once per head.
    if (!isFork && pr.headRef.startsWith("factory/")) {
      await ignore("factory_branch");
      tracked.evaluated = head.sha;
      return;
    }
    if (pr.draft && candidates.every((s) => !s.drafts)) return ignore("pull_request_draft");
    outcome.passed = true;

    // `opened`: never decided, and created after the source was first seen here.
    // `synchronized`: a head after one this intake has seen (taken or not).
    const created = Date.parse(pr.createdAt ?? "");
    const fresh = (s: PullSource) =>
      tracked.evaluated === null &&
      (tracked.taken === undefined || tracked.taken === head.sha) &&
      created > (openedSince[s.key] ?? Number.POSITIVE_INFINITY);
    const from = tracked.known ?? tracked.taken ?? null;
    const later = from !== null && from !== head.sha;
    const kindOk = candidates.filter((s) => (s.type === PR_OPENED ? fresh(s) : later));
    let source: PullSource | undefined;
    const misses = new Set<string>();
    const labels = new Set(pr.labels.map((l) => l.toLowerCase()));
    for (const candidate of kindOk) {
      const miss =
        pr.draft && !candidate.drafts
          ? "pull_request_draft"
          : candidate.labels.length && !candidate.labels.some((l) => labels.has(l.toLowerCase()))
            ? "label_missing"
            : candidate.authors.length && !candidate.authors.includes(pr.author.login.toLowerCase())
              ? "author_not_listed"
              : !passes(candidate, bindings(candidate))
                ? "when_false"
                : undefined;
      if (!miss) {
        source = candidate;
        break;
      }
      misses.add(miss);
    }
    if (!source) {
      const reason = !kindOk.length
        ? from === null
          ? "not_newly_opened"
          : "already_evaluated"
        : misses.size === 1
          ? ([...misses][0] as string)
          : "no_source_matched";
      await ignore(reason);
      return;
    }
    const reason = source.type === PR_OPENED ? "pull_request_opened" : "pull_request_synchronized";
    // From here the head has a decision, whatever it is.
    const decided = () => {
      tracked.evaluated = head.sha;
    };
    const admission = source.admission;
    const requester = pr.author;
    const reject = async (why: string) => {
      await record({ ...base(source), outcome: "rejected", reason: why });
      decided();
      if (admission.onRejected !== "notify_requester" || !options.notifyRejected) return;
      try {
        await options.notifyRejected({
          deliveryId,
          repo,
          number: head.number,
          url: pr.url,
          reason: why,
          sourceType: source.type,
          requiredRole: ROLES[admission.minRank] as Role,
          requester: requester.login,
          ...(source.id ? { sourceId: source.id } : {}),
        });
      } catch {
        deps.onError(`Could not notify the requester of ${externalId}`);
      }
    };
    if (requester.bot && admission.ignoreBots) {
      await record({ ...base(source), outcome: "ignored", reason: "requester_is_bot" });
      decided();
      return;
    }
    const rank = await permissionRank(deps.get, repo, requester.login, requester.id);
    if (rank === undefined || rank < admission.minRank) return reject("requester_not_admitted");

    const pendingKey = tracked.pendingKey?.head === head.sha ? tracked.pendingKey.key : undefined;
    const dedupeKey =
      pendingKey ??
      (admission.dedupeKey
        ? render(admission.dedupeKey, bindings(source, requester))
        : `${host}/${externalId}@${head.sha}`);
    const matched = { workflow: source.workflowName };
    const known = tracked.submitted[dedupeKey];
    if (known) {
      await record({
        ...base(source),
        ...matched,
        outcome: "duplicate",
        reason: "already_submitted",
        workItemId: known,
      });
      decided();
      return;
    }
    // The body is not kept in any cursor: read it now, and only for the head still current.
    const current = (await (await deps.get(`repos/${repo}/pulls/${head.number}`)).json()) as {
      body?: unknown;
      head?: { sha?: unknown };
    } | null;
    if (current?.head?.sha !== head.sha) {
      outcome.stale = true;
      return;
    }
    const body = typeof current.body === "string" && current.body ? current.body : undefined;
    const fallback: Principal = {
      kind: requester.bot ? "bot" : "user",
      id: requester.login,
      displayName: requester.login,
    };
    const resumed = tracked.pending === deliveryId || pendingKey !== undefined;
    const principal =
      (resumed ? tracked.pendingRequester : await issuePrincipal(requester)) ?? fallback;
    tracked.pending = deliveryId;
    tracked.pendingRequester = principal;
    tracked.pendingKey = { key: dedupeKey, head: head.sha };
    deps.save();
    const accepted = await submit({
      source: { type: source.type, externalId, url: pr.url, deliveryId },
      title: pr.title,
      ...(body ? { body } : {}),
      requester: principal,
      repo,
      labels: pr.labels,
      params,
      workflow: source.workflow,
      dedupeKey,
    });
    outcome.submitted = { key: dedupeKey, id: accepted.workItemId };
    // Kept even if the record below fails and the head moves before the retry.
    tracked.taken = head.sha;
    deps.save();
    const ours = !accepted.duplicate || resumed;
    await record({
      ...base(source),
      ...matched,
      outcome: ours ? "matched" : "duplicate",
      reason: ours ? reason : "dedupe_key_exists",
      workItemId: accepted.workItemId,
    });
    tracked.submitted[dedupeKey] = accepted.workItemId;
    decided();
  }

  /** True when the observation is handled (or given up on); false to retry later. */
  async function observePull(
    repo: string,
    repoCursor: PullRepoCursor,
    head: Head,
    openedSince: Record<string, number>,
  ) {
    const pr = head.pr;
    if (!pr) return true;
    repoCursor.tracked[head.number] ??= {
      since: deps.now(),
      fingerprint: null,
      seq: 0,
      evaluated: null,
      known: null,
      submitted: {},
    };
    const tracked = repoCursor.tracked[head.number] as TrackedPull;
    // Not `head.fingerprint`: that moves with every comment (`updated_at`).
    const fingerprint = hex([head.sha, head.baseRef, head.baseSha, pr.draft, pr.title, pr.labels]);
    if (tracked.fingerprint === fingerprint) return true;
    const failing = tracked.failing?.fingerprint === fingerprint ? tracked.failing : undefined;
    if (failing && failing.retryAt > deps.now()) return false;
    const deliveryId = `pull.${hex([host, repo, head.number, tracked.since, tracked.seq, fingerprint]).slice(0, 40)}`;
    const outcome: PullOutcome = { passed: false };
    try {
      // A head that already has a decision stays decided; only a retry of a failure runs again.
      if (tracked.evaluated !== head.sha || failing)
        await handlePull(repo, head, tracked, deliveryId, openedSince, outcome);
      if (outcome.stale) return false;
    } catch (error) {
      const counted = fail(failing, error, `${repo}#${head.number}`);
      if (!counted) return false;
      if (!counted.gaveUp) {
        tracked.failing = { ...counted.next, fingerprint };
        return false;
      }
      // Given up after the coordinator took the work item: the head is still taken.
      if (outcome.submitted) {
        tracked.submitted[outcome.submitted.key] = outcome.submitted.id;
        tracked.evaluated = head.sha;
      }
    }
    if (outcome.passed) tracked.known = head.sha;
    tracked.fingerprint = fingerprint;
    tracked.seq++;
    delete tracked.pending;
    delete tracked.pendingRequester;
    delete tracked.pendingKey;
    delete tracked.failing;
    if (tracked.evaluated !== null) delete tracked.taken;
    return true;
  }

  async function scanPulls() {
    if (!deps.listPulls) return;
    const repos = [...new Set(sources.pulls.flatMap((s) => s.repos))];
    cursor.pulls ??= {};
    for (const repo of repos) {
      if (deps.signal.aborted || deps.throttled()) break;
      cursor.pulls[repo] ??= { pages: {}, tracked: {} };
      const repoCursor = cursor.pulls[repo] as PullRepoCursor;
      try {
        const pages = await deps.listPulls(repo, repoCursor);
        if (!pages) continue;
        // A new `github.pull_request_opened` source counts from the first list it sees. Saved
        // at once: after a crash, a later time would miss the pull requests opened in between.
        // ponytail: this machine's clock, not GitHub's; allow for skew by enabling a source early.
        repoCursor.openedSince ??= {};
        const openedSince = repoCursor.openedSince;
        const current = new Set(
          sources.pulls
            .filter((s) => s.type === PR_OPENED && s.repos.includes(repo))
            .map((s) => s.key),
        );
        for (const key of Object.keys(openedSince)) if (!current.has(key)) delete openedSince[key];
        for (const key of current) {
          if (Object.hasOwn(openedSince, key)) continue;
          openedSince[key] = deps.now();
          deps.save();
        }
        const open = new Set<number>();
        for (const page of Object.values(pages)) {
          for (const head of page.heads) {
            if (deps.signal.aborted) return;
            open.add(head.number);
            delete repoCursor.tracked[head.number]?.closedAt;
            await observePull(repo, repoCursor, head, openedSince);
          }
        }
        // The listing is complete, so a pull request missing from it is closed. Its entry stays, so
        // a reopen at a new head is still a later head; it goes after the retention.
        // ponytail: 30 days of closed entries per repository; a reopen after that is a first sight.
        for (const [number, entry] of Object.entries(repoCursor.tracked)) {
          if (open.has(Number(number))) continue;
          entry.closedAt ??= deps.now();
          if (deps.now() - entry.closedAt > CLOSED_RETENTION_MS)
            delete repoCursor.tracked[Number(number)];
        }
      } catch {
        if (!deps.signal.aborted) deps.onError(`Could not list pull requests for ${repo}`);
      }
      deps.save();
    }
  }

  // ─── Schedules ──────────────────────────────────────────────────────────────────────────────

  const cronDelivery = (source: CronSource, due: number) => `cron.${source.key}.${compact(due)}`;

  async function fire(source: CronSource, state: CronCursor, due: number) {
    const deliveryId = cronDelivery(source, due);
    const dueIso = isoSeconds(due);
    const base = {
      deliveryId,
      sourceType: CRON_TYPE,
      ...(source.id ? { sourceId: source.id } : {}),
      externalId: `${source.key}@${dueIso}`,
    };
    const bindings = {
      work: {
        source: CRON_TYPE,
        requester: "schedule",
        repo: source.repo ?? "",
        labels: [],
        params: source.params ?? {},
      },
      schedule: { due: dueIso, cron: source.cron.expression },
      event: { type: CRON_TYPE, source: source.id ?? source.key },
    };
    if (!passes(source, bindings)) {
      await record({ ...base, outcome: "ignored", reason: "when_false" });
      return;
    }
    const dedupeKey = source.admission.dedupeKey
      ? render(source.admission.dedupeKey, bindings)
      : `${CRON_TYPE}/${source.key}@${dueIso}`;
    const resumed = state.pending === deliveryId;
    state.pending = deliveryId;
    deps.save();
    const accepted = await submit({
      source: { type: CRON_TYPE, externalId: base.externalId, deliveryId },
      title: source.title,
      ...(source.body ? { body: source.body } : {}),
      requester: { kind: "system", id: "schedule", displayName: `Schedule ${source.key}` },
      ...(source.repo ? { repo: source.repo } : {}),
      ...(source.params ? { params: source.params } : {}),
      workflow: source.workflow,
      dedupeKey,
    });
    const ours = !accepted.duplicate || resumed;
    await record({
      ...base,
      workflow: source.workflowName,
      outcome: ours ? "matched" : "duplicate",
      reason: ours ? "schedule_due" : "dedupe_key_exists",
      workItemId: accepted.workItemId,
    });
  }

  async function scanCron() {
    for (const source of sources.cron) {
      if (deps.signal.aborted) break;
      const now = deps.now();
      const state = cursor.cron[source.key];
      if (!state) {
        cursor.cron[source.key] = { last: now }; // a new schedule starts counting now
        deps.save();
        continue;
      }
      const due = previousDue(source.cron, now);
      if (due === undefined || due <= state.last) continue;
      const failing = state.failing?.due === due ? state.failing : undefined;
      if (failing && failing.retryAt > now) continue;
      try {
        const first = nextDue(source.cron, state.last);
        if (first !== undefined && first < due) {
          // Downtime: the due times before the latest are skipped, and recorded once.
          await record({
            deliveryId: `${cronDelivery(source, first)}.missed`,
            sourceType: CRON_TYPE,
            ...(source.id ? { sourceId: source.id } : {}),
            externalId: `${source.key}@${isoSeconds(first)}..${isoSeconds(due)}`,
            outcome: "ignored",
            reason: "missed_due_time",
          });
        }
        await fire(source, state, due);
      } catch (error) {
        const counted = fail(failing, error, `schedule ${source.key}`);
        if (!counted) continue;
        if (!counted.gaveUp) {
          state.failing = { ...counted.next, due };
          deps.save();
          continue;
        }
      }
      state.last = due;
      delete state.pending;
      delete state.failing;
      deps.save();
    }
  }

  return {
    async scan() {
      await scanCron();
      await scanIssues();
      await scanPulls();
    },
  };
}
