import { createHash } from "node:crypto";
import type { Change, ChangeFile, ChangeReader } from "@agentrail/gates";
import {
  array,
  count,
  failure,
  type GitHubClient,
  object,
  type Result,
  repoPath,
  string,
  success,
} from "./client.ts";

export function sha(value: unknown) {
  const s = string(value);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s)) throw Error();
  return s;
}
function revision(value: unknown) {
  const v = object(value);
  return { ref: string(v.ref), sha: sha(v.sha) };
}
function parsePR(value: unknown) {
  const pr = object(value),
    base = object(pr.base),
    repo = object(base.repo),
    user = object(pr.user);
  const slug = string(repo.full_name);
  repoPath(slug);
  // A deleted fork's PR has `head.repo: null`: its head repository is unknown, not the base.
  const fork = object(pr.head).repo;
  const headSlug = fork == null ? undefined : string(object(fork).full_name);
  if (headSlug !== undefined) repoPath(headSlug);
  if (typeof pr.draft !== "boolean") throw Error();
  const login = string(user.login);
  return {
    base: revision(base),
    head: revision(pr.head),
    repo: { slug, url: string(repo.clone_url) },
    headSlug,
    pullRequest: {
      number: count(pr.number),
      url: string(pr.html_url),
      title: string(pr.title),
      body: pr.body === null ? "" : string(pr.body),
      draft: pr.draft,
    },
    author: {
      login,
      kind: user.type === "Bot" || login.endsWith("[bot]") ? ("bot" as const) : ("user" as const),
    },
    labels: array(pr.labels).map((l) => string(object(l).name)),
    changedFiles: count(pr.changed_files),
  };
}
function parseFile(value: unknown): ChangeFile {
  const f = object(value),
    raw = string(f.status);
  const status = raw === "copied" ? "added" : raw === "changed" ? "modified" : raw;
  if (status !== "added" && status !== "removed" && status !== "modified" && status !== "renamed")
    throw Error();
  const added = count(f.additions),
    removed = count(f.deletions);
  return {
    path: string(f.filename),
    status,
    added,
    removed,
    binary: f.patch == null && added === 0 && removed === 0 && status !== "renamed",
    ...(status === "renamed" ? { previousPath: string(f.previous_filename) } : {}),
  };
}
export function gitPointer(
  change: Pick<Change, "repo" | "base" | "head"> & { pullRequest: { number: number; url: string } },
) {
  return {
    baseCommit: change.base.sha,
    baseRef: change.base.ref,
    branch: change.head.ref,
    commit: change.head.sha,
    pullRequest: { number: change.pullRequest.number, url: change.pullRequest.url },
    repo: change.repo.slug,
  };
}
export async function readPullRequest(
  client: GitHubClient,
  slug: string,
  number: number,
  signal?: AbortSignal,
): Promise<
  Result<{
    change: Change;
    reader: ChangeReader;
    /**
     * "owner/name" of the head repository: a fork's, or the base repository's. Undefined when
     * GitHub no longer knows it (the fork was deleted).
     */
    headSlug?: string;
  }>
> {
  let root: string;
  try {
    root = repoPath(slug);
  } catch {
    return failure("Invalid repository slug");
  }
  if (!Number.isSafeInteger(number) || number < 1) return failure("Invalid pull request number");
  const path = `${root}/pulls/${number}`,
    opts = signal ? { signal } : {};
  const first = await client.request(path, parsePR, opts);
  if (!first.ok) return first;
  const { changedFiles, headSlug, ...pr } = first.value;
  if (pr.pullRequest.number !== number || pr.repo.slug.toLowerCase() !== slug.toLowerCase())
    return failure("Unexpected pull request identity");
  if (changedFiles > 3000) return failure("Pull request exceeds the GitHub 3000-file limit");
  const files = await client.pages(
    `${path}/files?per_page=100`,
    (v) => array(v).map(parseFile),
    opts,
  );
  if (!files.ok) return files;
  if (
    files.value.length !== changedFiles ||
    new Set(files.value.map((f) => f.path)).size !== changedFiles
  )
    return failure("Incomplete pull request file list");
  const last = await client.request(path, parsePR, opts);
  if (!last.ok) return last;
  const canonical = JSON.stringify(gitPointer(pr));
  if (
    JSON.stringify(gitPointer(last.value)) !== canonical ||
    last.value.changedFiles !== changedFiles
  )
    return failure("Pull request changed while listing files");
  const change: Change = {
    ...pr,
    files: files.value,
    artifactHash: `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
  };
  // The reader reads a PR's diff and head files from the base repository, fork or not.
  return success({
    change,
    reader: createChangeReader(client, change, change.repo.slug, signal),
    ...(headSlug === undefined ? {} : { headSlug }),
  });
}
export function createChangeReader(
  client: GitHubClient,
  change: Change,
  headSlug = change.repo.slug,
  signal?: AbortSignal,
): ChangeReader {
  const root = repoPath(change.repo.slug),
    headRoot = change.pullRequest ? root : repoPath(headSlug),
    opts = signal ? { signal } : {};
  let diff: string | undefined;
  const cache = new Map<string, Uint8Array | null>();
  return {
    async patch() {
      if (diff !== undefined) return diff;
      const comparePath = `${root}/compare/${change.base.sha}...${change.head.sha}`;
      const r = await client.request(comparePath, string, {
        ...opts,
        accept: "application/vnd.github.diff",
      });
      if (!r.ok) {
        if (change.pullRequest && (r.error.status === 404 || r.error.status === 422)) {
          throw Error(
            `Pinned diff unavailable for ${change.repo.slug}#${change.pullRequest.number} (${r.error.status})`,
          );
        }
        throw Error(r.error.message);
      }
      diff = r.value;
      return diff;
    },
    async readFile(rev, path) {
      const parts = path.split("/");
      if (parts.some((s) => !s || s === "." || s === "..")) throw Error("Invalid repository path");
      const key = `${rev}/${path}`;
      if (cache.has(key)) return cache.get(key)?.slice() ?? null;
      const fileRoot = rev === "head" ? headRoot : root;
      const contentPath = `${fileRoot}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${change[rev].sha}`;
      const r = await client.request(
        contentPath,
        (value): Uint8Array | null | { rawSize: number } => {
          if (Array.isArray(value)) return null;
          const f = object(value);
          // A symlink to a directory, or to nothing, comes back as its target rather than as the
          // file it points to. Git stores the target as the link's content, so return those bytes,
          // as the git change reader does.
          if (f.type === "symlink") return new TextEncoder().encode(string(f.target));
          if (f.type !== "file") return null;
          // The contents API inlines files up to 1 MiB. Null would claim the file doesn't exist.
          if (count(f.size) > 1024 * 1024 || f.encoding === "none")
            return { rawSize: count(f.size) };
          if (f.encoding !== "base64") throw Error();
          const bytes = Buffer.from(string(f.content), "base64");
          if (bytes.length !== f.size) throw Error();
          return Uint8Array.from(bytes);
        },
        { ...opts, accept: "application/vnd.github.object+json" },
      );
      if (!r.ok && r.error.status !== 404) throw Error(r.error.message);
      let bytes = r.ok ? r.value : null;
      if (bytes !== null && !(bytes instanceof Uint8Array)) {
        if (bytes.rawSize > 16 * 1024 * 1024) throw Error(`${path} is larger than 16 MiB`);
        const raw = await client.request(
          contentPath,
          (v) => {
            if (!(v instanceof Uint8Array)) throw Error();
            return v;
          },
          { ...opts, accept: "application/vnd.github.raw+json", rawSize: bytes.rawSize },
        );
        if (!raw.ok) throw Error(raw.error.message);
        bytes = raw.value;
      }
      cache.set(key, bytes);
      return bytes?.slice() ?? null;
    },
  };
}
