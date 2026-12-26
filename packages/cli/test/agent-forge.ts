/**
 * A GitHub for `factory up --agents` tests, served from memory over a real bare repository (no
 * network): the routes intake, the effectors, the review bridge, the repo resolver and the check
 * run publisher call, with GitHub's REST and GraphQL shapes (trimmed to what they read). Pull
 * request heads follow the bare repository's branches, as GitHub's do after a push, and a merge
 * moves `main` to the approved head. As on GitHub, a draft is not merged until it is marked ready.
 *
 * It extends what `packages/intake/test/issue-forge.ts` (issues, events, permissions) and
 * `@agentrail/github/testing` (check runs) record, to the write routes those fakes don't have.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Connection } from "@agentrail/intake";

const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

type Login = { login: string; type: "User" | "Bot" };
const user = (login: string): Login => ({
  login,
  type: /\[bot\]$/.test(login) ? "Bot" : "User",
});

export type ForgeIssue = {
  number: number;
  title: string;
  body: string;
  /** `reporter` by default. */
  author?: string;
  state: "open" | "closed";
  labels: string[];
  createdAt?: number;
  updatedAt: number;
  events: { event: "labeled"; actor: string; label: string }[];
};
export type ForgePull = {
  number: number;
  title: string;
  body: string;
  base: string;
  head: string;
  draft: boolean;
  author: string;
  merged: boolean;
  /** Set on a pull request a contributor opened (`forge.pullRequest`). */
  labels?: string[];
  createdAt?: number;
  mergeSha?: string;
  autoMerge?: { mergeMethod: string };
};
export type ForgeReview = {
  id: number;
  user: Login;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  commit_id: string;
  body: string;
  submitted_at: string;
};
type InlineRemark = { path: string; line: number; body: string };
type Check = Record<string, unknown> & { id: number; head_sha: string; name: string };

export type Request = { method: string; path: string; body: unknown };

/** A repository with `main`: `files` committed as the base. */
export async function agentForge(options: {
  dir: string;
  slug: string;
  bot: string;
  files: Record<string, string>;
}) {
  const work = join(options.dir, "forge-work");
  await mkdir(work, { recursive: true });
  git(options.dir, ["init", "-q", "-b", "main", "--template=", work]);
  for (const [path, content] of Object.entries(options.files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), content);
  }
  git(work, ["add", "-A"]);
  git(work, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-q",
    "-m",
    "base",
  ]);
  const bare = join(options.dir, "forge.git");
  git(options.dir, ["clone", "-q", "--bare", work, bare]);
  const [owner] = options.slug.split("/") as [string];
  const api = "https://api.github.example";
  const web = "https://github.example";

  const issues: ForgeIssue[] = [];
  const roles = new Map<string, string>();
  const pulls: ForgePull[] = [];
  const reviews = new Map<number, ForgeReview[]>();
  const inline = new Map<number, (InlineRemark & { user: Login; commit_id: string })[]>();
  const comments = new Map<number, { id: number; body: string; user: Login; html_url: string }[]>();
  const checks: Check[] = [];
  const requests: Request[] = [];
  let clock = Date.UTC(2026, 10, 25, 12);
  let ids = 100;
  let rejectEdit = false;
  let requiredCheck: { name: string; passedHeads: Set<string> } | undefined;
  const pendingCheck = (head: string) =>
    requiredCheck && !requiredCheck.passedHeads.has(head) ? requiredCheck.name : undefined;

  const refSha = (ref: string): string | undefined => {
    try {
      return git(bare, ["rev-parse", "--verify", "-q", ref]);
    } catch {
      return undefined;
    }
  };
  const headOf = (pr: ForgePull) => refSha(`refs/heads/${pr.head}`) ?? "";
  const pullUrl = (n: number) => `${web}/${options.slug}/pull/${n}`;

  function mergePull(pr: ForgePull, head: string) {
    git(bare, ["update-ref", `refs/heads/${pr.base}`, head]);
    pr.merged = true;
    pr.mergeSha = head;
    delete pr.autoMerge;
  }

  function restPull(pr: ForgePull) {
    return {
      number: pr.number,
      html_url: pullUrl(pr.number),
      state: pr.merged ? "closed" : "open",
      merged: pr.merged,
      merge_commit_sha: pr.mergeSha ?? null,
      title: pr.title,
      body: pr.body,
      draft: pr.draft,
      user: user(pr.author),
      labels: (pr.labels ?? []).map((name, i) => ({ id: 300 + i, name })),
      created_at: new Date(pr.createdAt ?? clock).toISOString(),
      updated_at: new Date(pr.createdAt ?? clock).toISOString(),
      head: {
        ref: pr.head,
        sha: headOf(pr),
        label: `${owner}:${pr.head}`,
        repo: { full_name: options.slug },
      },
      base: {
        ref: pr.base,
        sha: refSha(`refs/heads/${pr.base}`),
        repo: { full_name: options.slug },
      },
    };
  }

  function issueJson(issue: ForgeIssue) {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      html_url: `${web}/${options.slug}/issues/${issue.number}`,
      user: { ...user(issue.author ?? "reporter"), id: 7 },
      labels: issue.labels.map((name, i) => ({ id: 200 + i, name })),
      assignees: [],
      created_at: new Date(issue.createdAt ?? issue.updatedAt).toISOString(),
      updated_at: new Date(issue.updatedAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
  }

  const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(status === 304 ? null : JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const tagged = (data: unknown, conditional: string | null) => {
    const etag = `W/"${createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 20)}"`;
    return conditional === etag ? json(null, 304, { etag }) : json(data, 200, { etag });
  };
  const missing = () => json({ message: "Not Found" }, 404);

  function graphql(body: { query: string; variables: Record<string, unknown> }) {
    // `github.mark_ready`: a draft becomes ready for review (GitHub merges no draft).
    if (/mutation EffectMarkReady/.test(body.query)) {
      const input = body.variables.input as { pullRequestId?: string } | undefined;
      const pr = pulls.find((p) => `PR_${p.number}` === input?.pullRequestId);
      if (!pr) return json({ errors: [{ message: "Could not resolve to a PullRequest" }] });
      pr.draft = false;
      const pullRequest = {
        number: pr.number,
        url: pullUrl(pr.number),
        headRefOid: headOf(pr),
        isDraft: false,
      };
      return json({ data: { markPullRequestReadyForReview: { pullRequest } } });
    }
    if (/mutation EffectEnableAutoMerge/.test(body.query)) {
      const input = body.variables.input as {
        pullRequestId: string;
        expectedHeadOid: string;
        mergeMethod: string;
      };
      const pr = pulls.find((p) => `PR_${p.number}` === input.pullRequestId);
      if (!pr) return json({ errors: [{ message: "Could not resolve to a PullRequest" }] });
      const head = headOf(pr);
      if (head !== input.expectedHeadOid)
        return json({ errors: [{ message: "Head SHA did not match" }] });
      pr.autoMerge = { mergeMethod: input.mergeMethod };
      return json({ data: { enablePullRequestAutoMerge: { pullRequest: graphPull(pr) } } });
    }
    if (/mutation EffectDisableAutoMerge/.test(body.query)) {
      const input = body.variables.input as { pullRequestId: string };
      const pr = pulls.find((p) => `PR_${p.number}` === input.pullRequestId);
      if (!pr) return json({ errors: [{ message: "Could not resolve to a PullRequest" }] });
      delete pr.autoMerge;
      return json({ data: { disablePullRequestAutoMerge: { pullRequest: graphPull(pr) } } });
    }
    if (!/query EffectPullRequest/.test(body.query))
      return json({ errors: [{ message: "unsupported GraphQL operation" }] });
    const pr = pulls.find((p) => p.number === body.variables.number);
    if (!pr) return json({ data: { repository: { pullRequest: null } } });
    return json({
      data: { repository: { pullRequest: graphPull(pr) } },
    });
  }

  function graphPull(pr: ForgePull) {
    return {
      id: `PR_${pr.number}`,
      number: pr.number,
      url: pullUrl(pr.number),
      headRefOid: headOf(pr),
      isDraft: pr.draft,
      baseRefName: pr.base,
      baseRefOid: refSha(`refs/heads/${pr.base}`),
      merged: pr.merged,
      mergeCommit: pr.mergeSha ? { oid: pr.mergeSha } : null,
      mergeQueue: null,
      mergeQueueEntry: null,
      state: pr.merged ? "MERGED" : "OPEN",
      mergeStateStatus: pendingCheck(headOf(pr)) ? "BLOCKED" : "CLEAN",
      reviewDecision: null,
      // An expected check has not posted a status yet.
      statusCheckRollup: null,
      potentialMergeCommit: null,
      autoMergeRequest: pr.autoMerge ? { mergeMethod: pr.autoMerge.mergeMethod } : null,
    };
  }

  async function handle(url: URL, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const path = url.pathname;
    requests.push({ method, path: path + url.search, body });
    const conditional = new Headers(init.headers).get("if-none-match");
    if (path === "/graphql" && method === "POST") return graphql(body);
    const prefix = `/repos/${options.slug}`;
    if (!path.startsWith(prefix)) return missing();
    const rest = path.slice(prefix.length);
    if (rest === "" && method === "GET")
      return json({
        full_name: options.slug,
        default_branch: "main",
        clone_url: `${web}/${options.slug}.git`,
      });
    const ref = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (ref && method === "GET") {
      const sha = refSha(`refs/heads/${decodeURIComponent(ref[1] as string)}`);
      return sha
        ? json({ ref: `refs/heads/${ref[1]}`, object: { sha, type: "commit" } })
        : missing();
    }
    if (rest === "/issues" && method === "GET") {
      const state = url.searchParams.get("state");
      const since = url.searchParams.get("since");
      const listed = issues
        .filter((i) => state === "all" || i.state === state)
        .filter((i) => !since || i.updatedAt >= Date.parse(since))
        .sort((a, b) => a.updatedAt - b.updatedAt);
      return tagged(listed.map(issueJson), conditional);
    }
    const events = /^\/issues\/(\d+)\/events$/.exec(rest);
    if (events) {
      const issue = issues.find((i) => i.number === Number(events[1]));
      return issue
        ? json(
            issue.events.map((e, i) => ({
              id: 5000 + i,
              event: e.event,
              actor: user(e.actor),
              label: { name: e.label },
              created_at: "2026-11-25T12:00:00Z",
            })),
          )
        : pulls.some((p) => p.number === Number(events[1]))
          ? json([])
          : missing();
    }
    const permission = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
    if (permission) {
      const login = decodeURIComponent(permission[1] as string);
      const role = roles.get(login);
      return role ? json({ permission: role, role_name: role, user: user(login) }) : missing();
    }
    const editComment = /^\/issues\/comments\/(\d+)$/.exec(rest);
    if (editComment && method === "PATCH") {
      if (rejectEdit) {
        rejectEdit = false;
        return json({ message: "Fixture refused the edit" }, 422);
      }
      const comment = [...comments.values()].flat().find((c) => c.id === Number(editComment[1]));
      if (!comment) return missing();
      comment.body = body.body;
      return json(comment);
    }
    const issueComments = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (issueComments) {
      const n = Number(issueComments[1]);
      const list = comments.get(n) ?? [];
      if (method === "POST") {
        const comment = {
          id: ++ids,
          body: String(body?.body ?? ""),
          user: user(options.bot),
          html_url: `${web}/${options.slug}/issues/${n}#issuecomment-${ids}`,
        };
        comments.set(n, [...list, comment]);
        return json(comment, 201);
      }
      return json(list);
    }
    if (rest === "/pulls" && method === "GET") {
      const head = url.searchParams.get("head")?.split(":")[1];
      return json(pulls.filter((p) => !head || p.head === head).map(restPull));
    }
    if (rest === "/pulls" && method === "POST") {
      if (!refSha(`refs/heads/${body.head}`))
        return json({ message: "Validation Failed", errors: [{ field: "head" }] }, 422);
      const pr: ForgePull = {
        number: pulls.length + issues.length + 1,
        title: body.title,
        body: body.body,
        base: body.base,
        head: body.head,
        draft: body.draft === true,
        author: options.bot,
        merged: false,
      };
      pulls.push(pr);
      return json(restPull(pr), 201);
    }
    const reviewComments = /^\/pulls\/(\d+)\/reviews\/(\d+)\/comments$/.exec(rest);
    if (reviewComments && method === "GET")
      return json(inline.get(Number(reviewComments[2])) ?? []);
    const pull = /^\/pulls\/(\d+)(\/[a-z]+)?$/.exec(rest);
    if (pull) {
      const pr = pulls.find((p) => p.number === Number(pull[1]));
      if (!pr) return missing();
      if (pull[2] === "/reviews" && method === "GET")
        return tagged(reviews.get(pr.number) ?? [], conditional);
      if (pull[2] === "/merge" && method === "PUT") {
        // GitHub refuses to merge a draft (R2a FLOW-01, R2b EFF-01: the first e2e missed that).
        if (pr.draft) return json({ message: "Pull Request is still a draft" }, 405);
        const head = headOf(pr);
        if (body?.sha !== head) return json({ message: "Head branch was modified" }, 409);
        const pending = pendingCheck(head);
        if (pending)
          return json({ message: `Required status check "${pending}" is expected` }, 405);
        mergePull(pr, head);
        return json({ merged: true, sha: head, message: "Pull Request successfully merged" });
      }
      if (!pull[2] && method === "GET") return json(restPull(pr));
      return missing();
    }
    // A commit's combined status: this forge has no CI, so no statuses.
    const commitStatus = /^\/commits\/([a-f0-9]+)\/status$/.exec(rest);
    if (commitStatus && method === "GET")
      return json({ sha: commitStatus[1], state: "pending", total_count: 0, statuses: [] });
    const commitChecks = /^\/commits\/([a-f0-9]+)\/check-runs$/.exec(rest);
    if (commitChecks) {
      const list = checks.filter((c) => c.head_sha === commitChecks[1]);
      return json({ total_count: list.length, check_runs: list });
    }
    if (rest === "/check-runs" && method === "POST") {
      const check: Check = { ...body, id: checks.length + 1 };
      checks.push(check);
      return json(check, 201);
    }
    const checkRun = /^\/check-runs\/(\d+)$/.exec(rest);
    if (checkRun) {
      const check = checks.find((c) => c.id === Number(checkRun[1]));
      if (!check) return missing();
      const output = (check.output ?? {}) as Record<string, unknown>;
      const annotations = Array.isArray(output.annotations) ? output.annotations : [];
      if (method === "GET")
        return json({ ...check, output: { ...output, annotations_count: annotations.length } });
      if (method === "PATCH") {
        Object.assign(check, body, {
          output: {
            ...body.output,
            annotations: [...annotations, ...(body.output?.annotations ?? [])],
          },
        });
        return json(check);
      }
    }
    return missing();
  }

  const connection: Connection = {
    host: "github.example",
    baseUrl: `${api}/`,
    // Writable, as an installation token is (a read-only provider refuses writes).
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-forge" }) },
    fetch: (url, init) => handle(url, init),
  };

  return {
    bare,
    baseSha: refSha("refs/heads/main") as string,
    connection,
    issues,
    pulls,
    checks,
    comments,
    requests,
    refSha,
    headOf,
    requireCheck(name: string) {
      requiredCheck = { name, passedHeads: new Set() };
    },
    passRequiredCheck(head: string) {
      if (!requiredCheck) throw new Error("No required check");
      requiredCheck.passedHeads.add(head);
      // A writer can move the head after enabling auto-merge. When CI passes,
      // GitHub auto-merges the current head.
      for (const pr of pulls) if (pr.autoMerge && headOf(pr) === head) mergePull(pr, head);
    },
    rejectNextCommentEdit() {
      rejectEdit = true;
    },
    grant(login: string, role: "read" | "write" | "admin") {
      roles.set(login, role);
    },
    /** An open issue, labelled by `actor` when `label` is given. */
    issue(
      fields: Pick<ForgeIssue, "title" | "body" | "author" | "createdAt"> & {
        label?: string;
        actor?: string;
      },
    ): ForgeIssue {
      const { label, actor = "maintainer", ...rest } = fields;
      clock += 60_000;
      const issue: ForgeIssue = {
        number: issues.length + pulls.length + 1,
        ...rest,
        state: "open",
        labels: label ? [label] : [],
        updatedAt: clock,
        events: label ? [{ event: "labeled", actor, label }] : [],
      };
      issues.push(issue);
      return issue;
    },
    /**
     * An open pull request a contributor opened: one commit on top of `main` (`files` added),
     * on branch `branch` and at `refs/pull/<n>/head`, as GitHub serves it. `main` is untouched.
     */
    pullRequest(fields: {
      title: string;
      author: string;
      branch: string;
      files: Record<string, string>;
      labels?: string[];
      createdAt?: number;
    }): ForgePull {
      const number = issues.length + pulls.length + 1;
      git(work, ["checkout", "-q", "-b", fields.branch, "main"]);
      for (const [path, text] of Object.entries(fields.files))
        writeFileSync(join(work, path), text);
      git(work, ["add", "-A"]);
      git(work, [
        "-c",
        "user.name=Contributor",
        "-c",
        "user.email=contributor@example.test",
        "commit",
        "-q",
        "-m",
        fields.title,
      ]);
      git(work, ["push", "-q", bare, `HEAD:refs/heads/${fields.branch}`]);
      git(work, ["push", "-q", bare, `HEAD:refs/pull/${number}/head`]);
      git(work, ["checkout", "-q", "main"]);
      const pr: ForgePull = {
        number,
        title: fields.title,
        body: "",
        base: "main",
        head: fields.branch,
        draft: false,
        author: fields.author,
        merged: false,
        labels: fields.labels ?? [],
        createdAt: fields.createdAt ?? Date.now(),
      };
      pulls.push(pr);
      return pr;
    },
    dismissReview(number: number, login: string) {
      const vote = reviews
        .get(number)
        ?.findLast((r) => r.user.login === login && r.state === "APPROVED");
      if (!vote) throw Error("Missing approval");
      vote.state = "DISMISSED";
    },
    /** A review on a pull request, on its current head unless `commit` says otherwise. */
    review(
      number: number,
      login: string,
      state: ForgeReview["state"],
      commit?: string,
      remarks?: { body?: string; comments?: InlineRemark[] },
    ) {
      const pr = pulls.find((p) => p.number === number);
      if (!pr) throw new Error(`no pull request #${number}`);
      const list = reviews.get(number) ?? [];
      list.push({
        id: ++ids,
        user: user(login),
        state,
        commit_id: commit ?? headOf(pr),
        body: remarks?.body ?? (state === "CHANGES_REQUESTED" ? "Please rename the helper." : ""),
        submitted_at: new Date(clock).toISOString(),
      });
      inline.set(
        ids,
        (remarks?.comments ?? []).map((c) => ({
          ...c,
          user: user(login),
          commit_id: commit ?? headOf(pr),
        })),
      );
      reviews.set(number, list);
    },
  };
}

export type AgentForge = Awaited<ReturnType<typeof agentForge>>;
