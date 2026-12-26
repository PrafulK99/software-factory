/**
 * Recorded-shape GitHub responses for issue intake, served from memory (no network): the issues
 * list (ETags, `since`, `state`, pagination), issue events and collaborator permissions. The
 * JSON follows GitHub's REST responses (fields trimmed to what intake reads, plus a few it
 * ignores, so parsing is tested against the real shape).
 */
import { createHash } from "node:crypto";
import type { IntakeEventReceivedPayload } from "@agentrail/contracts";
import { staticToken } from "@agentrail/github";
import type { Result, WorkItemAccepted, WorkItemRequest } from "@agentrail/workflow";

export const repo = "acme/widget";
export const bot = "acme-factory";

type User = { login: string; type: "User" | "Bot" };
export const user = (login: string): User => ({
  login,
  type: /\[bot\]$/.test(login) ? "Bot" : "User",
});

export type FakeIssue = {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  labels: string[];
  assignees: string[];
  author: string;
  /** The author's account id, 7 by default. */
  authorId?: number;
  createdAt?: number;
  updatedAt: number;
  /** Listed by the issues API as a pull request. */
  pullRequest?: boolean;
  events: {
    event: "labeled" | "assigned";
    actor: string;
    actorId?: number;
    label?: string;
    assignee?: string;
  }[];
};

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function issueJson(issue: FakeIssue) {
  return {
    url: `https://api.github.example/repos/${repo}/issues/${issue.number}`,
    html_url: `https://github.example/${repo}/${issue.pullRequest ? "pull" : "issues"}/${issue.number}`,
    id: 1000 + issue.number,
    node_id: `I_kwDO${issue.number}`,
    number: issue.number,
    title: issue.title,
    user: { ...user(issue.author), id: issue.authorId ?? 7, site_admin: false },
    labels: issue.labels.map((name, i) => ({
      id: 200 + i,
      name,
      color: "ededed",
      default: false,
    })),
    state: issue.state,
    locked: false,
    assignee: issue.assignees[0] ? user(issue.assignees[0]) : null,
    assignees: issue.assignees.map(user),
    comments: 0,
    created_at: iso(issue.createdAt ?? Date.UTC(2026, 10, 1)),
    updated_at: iso(issue.updatedAt),
    closed_at: issue.state === "closed" ? "2026-11-02T00:00:00Z" : null,
    author_association: "NONE",
    body: issue.body,
    ...(issue.pullRequest
      ? { pull_request: { url: `https://api.github.example/repos/${repo}/pulls/${issue.number}` } }
      : {}),
  };
}

export function issueForge(options: { pageSize?: number; date?: () => number } = {}) {
  const pageSize = options.pageSize ?? 100;
  const issues: FakeIssue[] = [];
  const roles = new Map<
    string,
    { permission: string; role_name: string; user: User & { id?: number } }
  >();
  const requests: { path: string; etag: string | null; status: number }[] = [];
  let clock = Date.UTC(2026, 10, 25, 12);
  let failure: Response | undefined;
  const tick = () => {
    clock += 60_000;
    return clock;
  };
  const fetch = async (url: URL, init: RequestInit) => {
    const conditional = new Headers(init.headers).get("if-none-match");
    const reply = (status: number, response: Response) => {
      requests.push({ path: url.pathname + url.search, etag: conditional, status });
      return response;
    };
    if (failure) {
      const r = failure;
      failure = undefined;
      return reply(r.status, r);
    }
    const path = url.pathname;
    if (path === `/repos/${repo}/issues`) {
      const state = url.searchParams.get("state");
      const since = url.searchParams.get("since");
      const page = Number(url.searchParams.get("page") ?? 1);
      const listed = issues
        .filter((i) => state === "all" || i.state === state)
        .filter((i) => !since || i.updatedAt >= Date.parse(since))
        .sort((a, b) => a.updatedAt - b.updatedAt || a.number - b.number);
      const data = listed.slice((page - 1) * pageSize, page * pageSize).map(issueJson);
      const tag = `W/"${createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 20)}"`;
      const headers = new Headers({ etag: tag });
      if (options.date) headers.set("date", new Date(options.date()).toUTCString());
      if (listed.length > page * pageSize) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers.set("link", `<${next.href}>; rel="next"`);
      }
      return conditional === tag
        ? reply(304, new Response(null, { status: 304, headers }))
        : reply(200, Response.json(data, { headers }));
    }
    const events = /^\/repos\/acme\/widget\/issues\/(\d+)\/events$/.exec(path);
    if (events) {
      const issue = issues.find((i) => i.number === Number(events[1]));
      if (!issue) return reply(404, Response.json({ message: "Not Found" }, { status: 404 }));
      return reply(
        200,
        Response.json(
          issue.events.map((e, i) => ({
            id: 5000 + i,
            event: e.event,
            actor: { ...user(e.actor), ...(e.actorId === undefined ? {} : { id: e.actorId }) },
            created_at: "2026-11-01T00:00:00Z",
            ...(e.label ? { label: { name: e.label, color: "ededed" } } : {}),
            ...(e.assignee ? { assignee: user(e.assignee), assigner: user(e.actor) } : {}),
          })),
        ),
      );
    }
    const permission = /^\/repos\/acme\/widget\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (permission) {
      const login = decodeURIComponent(permission[1] as string);
      const role = roles.get(login);
      if (!role) return reply(404, Response.json({ message: "Not Found" }, { status: 404 }));
      return reply(200, Response.json(role));
    }
    return reply(404, Response.json({ message: "Not Found" }, { status: 404 }));
  };
  let next = 1;
  return {
    connection: {
      host: "github.example",
      baseUrl: "https://api.github.example/",
      tokenProvider: staticToken("test-token-issues"),
      fetch,
    },
    issues,
    requests,
    grant(login: string, role: "read" | "triage" | "write" | "maintain" | "admin", id?: number) {
      const permission = role === "maintain" ? "write" : role === "triage" ? "read" : role;
      roles.set(login, {
        permission,
        role_name: role,
        user: { ...user(login), ...(id !== undefined && { id }) },
      });
    },
    /** Adds an issue labelled (or assigned) by `actor`. */
    add(fields: Partial<FakeIssue> & { actor?: string; actorId?: number } = {}): FakeIssue {
      const { actor = "maintainer", actorId, ...rest } = fields;
      const eventActor = { actor, ...(actorId === undefined ? {} : { actorId }) };
      const issue: FakeIssue = {
        number: next++,
        title: "Fix the widget",
        body: "It wobbles.",
        state: "open",
        labels: [],
        assignees: [],
        author: "reporter",
        updatedAt: tick(),
        events: [],
        ...rest,
      };
      for (const label of issue.labels)
        issue.events.push({ event: "labeled", ...eventActor, label });
      for (const assignee of issue.assignees)
        issue.events.push({ event: "assigned", ...eventActor, assignee });
      issues.push(issue);
      return issue;
    },
    /** Changes an issue the way GitHub would: a new `updated_at`, and an event for a label. */
    update(
      issue: FakeIssue,
      change: { label?: string; state?: "open" | "closed"; actor?: string },
    ) {
      if (change.label) {
        issue.labels.push(change.label);
        issue.events.push({
          event: "labeled",
          actor: change.actor ?? "maintainer",
          label: change.label,
        });
      }
      if (change.state) issue.state = change.state;
      issue.updatedAt = tick();
    },
    fail(response: Response) {
      failure = response;
    },
  };
}

export type IssueForge = ReturnType<typeof issueForge>;

/** A coordinator that dedupes by key, as the engine does. Failures can be queued. */
export function fakeCoordinator() {
  const items = new Map<string, string>();
  const submitted: WorkItemRequest[] = [];
  const recorded: IntakeEventReceivedPayload[] = [];
  /** Intake events by delivery id: the engine refuses a repeated key with another body. */
  const receipts = new Map<string, string>();
  const failSubmit: string[] = [];
  const failRecord: string[] = [];
  let ids = 0;
  return {
    items,
    submitted,
    recorded,
    failSubmit,
    failRecord,
    async submitWorkItem(request: WorkItemRequest): Promise<Result<WorkItemAccepted>> {
      const message = failSubmit.shift();
      if (message) return { ok: false, error: { code: "unavailable", message } };
      submitted.push(request);
      const known = items.get(request.dedupeKey);
      if (known)
        return { ok: true, value: { workItemId: known, runId: `r_${known}`, duplicate: true } };
      const id = `w_${++ids}`;
      items.set(request.dedupeKey, id);
      return { ok: true, value: { workItemId: id, runId: `r_${id}`, duplicate: false } };
    },
    async recordIntake(payload: IntakeEventReceivedPayload): Promise<Result<void>> {
      const message = failRecord.shift();
      if (message) return { ok: false, error: { code: "unavailable", message } };
      const body = JSON.stringify(payload);
      const seen = receipts.get(payload.deliveryId);
      if (seen !== undefined) {
        return seen === body
          ? { ok: true, value: undefined }
          : { ok: false, error: { code: "unavailable", message: "key conflict" } };
      }
      receipts.set(payload.deliveryId, body);
      recorded.push(payload);
      return { ok: true, value: undefined };
    },
  };
}
