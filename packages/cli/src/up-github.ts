/**
 * What `factory up --agents` reads from GitHub besides intake: a repository's default branch and
 * its head (the base an agent stage clones), CODEOWNERS at a change's base (the review
 * resolver's input), and the App's bot identity (the effectors' marker login and the commits'
 * author).
 */
import type { Principal, StageInstance } from "@agentrail/contracts";
import type { GitHubClient } from "@agentrail/github";
import type { ChangeSource } from "@agentrail/verify";
import {
  currentChange,
  gitChangeOf,
  type RepoInfo,
  type RequestBuildError,
  type Result,
  type RunView,
} from "@agentrail/workflow";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const PULL_REQUEST_SOURCES = new Set([
  "github.pull_request_opened",
  "github.pull_request_synchronized",
]);

/**
 * A pull request work item pins the base and head its intake recorded; no GitHub call. `head_ref`
 * (the contributor's branch, maybe in a fork) is never used: GitHub serves every head, forks
 * included, at `refs/pull/<n>/head` on the base repository. Bad params fail closed.
 */
function pullRequestRepo(
  cloneUrl: string,
  params: Record<string, unknown> | undefined,
): Result<RepoInfo, RequestBuildError> {
  const p = params ?? {};
  const bad = (what: string): Result<RepoInfo, RequestBuildError> => ({
    ok: false,
    error: {
      code: "pull_request_invalid",
      message: `the pull request work item has ${what}`,
      retryable: false,
    },
  });
  const { pr_number, base_ref, base_sha, head_sha } = p;
  if (typeof pr_number !== "number" || !Number.isSafeInteger(pr_number) || pr_number < 1)
    return bad("no valid pr_number");
  if (typeof base_ref !== "string" || base_ref === "") return bad("no base_ref");
  if (typeof base_sha !== "string" || !SHA.test(base_sha)) return bad("no valid base_sha");
  if (typeof head_sha !== "string" || !SHA.test(head_sha)) return bad("no valid head_sha");
  return {
    ok: true,
    value: {
      cloneUrl,
      baseRef: base_ref,
      baseSha: base_sha,
      head: { ref: `refs/pull/${pr_number}/head`, sha: head_sha },
    },
  };
}

/** The repository's default branch and its head commit, and the HTTPS clone URL. */
export function repoResolver(github: GitHubClient, host: string) {
  const web = host === "github.com" ? "https://github.com" : `https://${host}`;
  return async (
    slug: string,
    signal: AbortSignal,
    workItem?: { source: { type: string }; params?: Record<string, unknown> },
  ): Promise<Result<RepoInfo, RequestBuildError>> => {
    if (workItem && PULL_REQUEST_SOURCES.has(workItem.source.type)) {
      return pullRequestRepo(`${web}/${slug}.git`, workItem.params);
    }
    const repo = await github.request(
      `repos/${slug}`,
      (v) => {
        if (!isRecord(v) || typeof v.default_branch !== "string") throw Error("not a repository");
        return v.default_branch;
      },
      { signal },
    );
    if (!repo.ok)
      return {
        ok: false,
        error: { code: "repo_unreadable", message: `${slug}: ${repo.error.message}` },
      };
    const branch = repo.value;
    const head = await github.request(
      `repos/${slug}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
      (v) => {
        const object = isRecord(v) && isRecord(v.object) ? v.object : undefined;
        if (typeof object?.sha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(object.sha))
          throw Error("not a ref");
        return object.sha;
      },
      { signal },
    );
    if (!head.ok)
      return {
        ok: false,
        error: { code: "repo_unreadable", message: `${slug}@${branch}: ${head.error.message}` },
      };
    return {
      ok: true,
      value: { cloneUrl: `${web}/${slug}.git`, baseRef: branch, baseSha: head.value },
    };
  };
}

/** GitHub's CODEOWNERS locations, in the order GitHub reads them. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/**
 * The approval resolver inputs for a run: CODEOWNERS at the base of the change the approval binds
 * (never the head: a change can't name its own reviewers).
 */
export function resolverInputs(changes: ChangeSource) {
  return async (
    run: RunView,
    _stage: StageInstance,
  ): Promise<{ codeowners?: string; teams?: Record<string, Principal[]> }> => {
    const record = currentChange(run);
    const change = record ? gitChangeOf(run, record.hash) : undefined;
    if (!change) return {};
    const read = await changes.read(
      { git: change.git, hash: change.hash },
      AbortSignal.timeout(60_000),
    );
    if (!read.ok) return {};
    for (const path of CODEOWNERS_PATHS) {
      const bytes = await read.value.reader.readFile("base", path).catch(() => null);
      if (bytes) return { codeowners: new TextDecoder().decode(bytes) };
    }
    return {};
  };
}

export type BotIdentity = {
  /** The App's bot login, `<slug>[bot]`: the effectors' recovery markers check it. */
  login: string;
  principal: Principal;
  /** The factory's commits' author. */
  git: { name: string; email: string };
};

/** The App's bot. Its user id makes the noreply address GitHub links commits by. */
export async function botIdentity(
  github: GitHubClient,
  appSlug: string,
  signal: AbortSignal,
): Promise<BotIdentity> {
  const login = `${appSlug}[bot]`;
  const user = await github.request(
    `users/${encodeURIComponent(login)}`,
    (v) => (isRecord(v) && typeof v.id === "number" ? v.id : undefined),
    { signal },
  );
  const id = user.ok ? user.value : undefined;
  return {
    login,
    principal: { kind: "bot", id: login, displayName: login },
    git: {
      name: login,
      email: `${id === undefined ? "" : `${id}+`}${login}@users.noreply.github.com`,
    },
  };
}

/** The one account that owns every repository (the effectors act for one installation owner). */
export function repositoryOwner(repos: readonly string[]): Result<string> {
  const owners = [...new Set(repos.map((r) => r.split("/")[0]?.toLowerCase() ?? ""))];
  if (owners.length === 1 && owners[0]) return { ok: true, value: owners[0] };
  return {
    ok: false,
    error: {
      code: "owners",
      message:
        owners.length === 0
          ? "no repository is configured: set filter.repos on an issue intake source or pass --repo owner/name"
          : `every repository must belong to one owner (the App installation's), not ${owners.join(", ")}`,
    },
  };
}
