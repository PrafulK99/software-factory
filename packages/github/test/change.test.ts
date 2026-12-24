import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createChangeReader,
  createGitHubClient,
  readPullRequest,
  staticToken,
} from "../src/index.ts";
import { createFakeGitHub } from "../src/testing/index.ts";
import { base, fixture, head, slug, unwrap } from "./fixtures.ts";

let fake: Awaited<ReturnType<typeof createFakeGitHub>>,
  seed: ReturnType<typeof fixture>,
  client: ReturnType<typeof createGitHubClient>;
beforeEach(async () => {
  seed = fixture();
  fake = await createFakeGitHub({ repos: [seed.repo], pageSize: 1 });
  client = createGitHubClient({ ...fake, tokenProvider: staticToken("test-token-read") });
});
afterEach(async () => {
  await fake.close();
});
it("maps all pages and hashes exactly the manifest pointer", async () => {
  const { change, reader } = unwrap(await readPullRequest(client, slug, 7));
  const canonical = `{"baseCommit":"${base}","baseRef":"main","branch":"topic","commit":"${head}","pullRequest":{"number":7,"url":"${fake.baseUrl}/${slug}/pull/7"},"repo":"factory/demo"}`;
  expect(change.artifactHash).toBe(
    `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
  );
  expect(change.labels).toEqual(["verify"]);
  expect(change.author.kind).toBe("bot");
  expect(change.files).toEqual([
    { path: "new", previousPath: "old", status: "renamed", added: 2, removed: 1, binary: false },
    { path: "bin", status: "added", added: 0, removed: 0, binary: true },
  ]);
  expect(await reader.patch()).toBe(seed.pr.diff);
  expect(await reader.patch()).toBe(seed.pr.diff);
  expect(fake.requests.filter((r) => r.path.includes("/compare/"))).toHaveLength(1);
  expect(new TextDecoder().decode((await reader.readFile("base", "old")) ?? undefined)).toBe(
    "before",
  );
  expect(new TextDecoder().decode((await reader.readFile("head", "new")) ?? undefined)).toBe(
    "after",
  );
  // Null means "not at this revision"; binary files come back as bytes; oversize files throw.
  expect(await reader.readFile("head", "old")).toBe(null);
  expect(Array.from((await reader.readFile("head", "bin")) ?? [])).toEqual([0, 200]);
  expect((await reader.readFile("head", "large"))?.length).toBe(1024 * 1024 + 1);
  const files = seed.repo.contents?.[head];
  if (!files) throw Error("missing fixture contents");
  files.huge = new Uint8Array(16 * 1024 * 1024 + 1);
  await expect(reader.readFile("head", "huge")).rejects.toThrow("larger than 16 MiB");
});
it("reads fork PR diffs and head files from the base repository without ABA drift", async () => {
  seed.pr.head.repo = "contrib/demo";
  const scoped = createGitHubClient({
    ...fake,
    tokenProvider: staticToken("test-token-install"),
    fetch: (url, init) => {
      if (String(url).includes("/repos/contrib/demo/")) {
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return fetch(url, init);
    },
  });
  const { change, reader } = unwrap(await readPullRequest(scoped, slug, 7));
  expect(await reader.patch()).toBe(seed.pr.diff);
  expect(new TextDecoder().decode((await reader.readFile("head", "new")) ?? undefined)).toBe(
    "after",
  );
  expect((await reader.readFile("head", "large"))?.length).toBe(1024 * 1024 + 1);
  expect(await reader.readFile("head", "old")).toBe(null);
  expect(
    fake.requests.filter((r) => r.path === `/repos/${slug}/compare/${base}...${head}`),
  ).toHaveLength(1);
  expect(
    fake.requests.filter(
      (r) => r.path === `/repos/${slug}/pulls/7` && r.accept === "application/vnd.github.diff",
    ),
  ).toHaveLength(0);
  expect(fake.requests.filter((r) => r.path.includes("/repos/contrib/demo/"))).toHaveLength(0);

  // Deleted fork (head.repo: null) still reads head files from the base repository.
  seed.pr.head.repo = null;
  const deletedFork = unwrap(await readPullRequest(scoped, slug, 7));
  expect(
    new TextDecoder().decode((await deletedFork.reader.readFile("head", "new")) ?? undefined),
  ).toBe("after");

  // Fail closed when the pinned compare diff is unavailable instead of reading a mutable PR diff.
  fake.inject({ path: `/repos/${slug}/compare/${base}...${head}`, status: 404 });
  const unavailable = createChangeReader(scoped, change);
  await expect(unavailable.patch()).rejects.toThrow("Pinned diff unavailable");

  // Non-PR callers still honor an explicit headSlug override.
  const { pullRequest: _ignored, ...nonPr } = change;
  const direct = createChangeReader(scoped, nonPr, "contrib/demo");
  await expect(direct.readFile("head", "new")).rejects.toThrow(
    "Resource not accessible by integration",
  );
});
it("rejects truncated and over-cap file lists", async () => {
  seed.pr.changedFiles = 3;
  expect(await readPullRequest(client, slug, 7)).toMatchObject({
    ok: false,
    error: { message: "Incomplete pull request file list" },
  });
  seed.pr.changedFiles = 3001;
  expect((await readPullRequest(client, slug, 7)).ok).toBe(false);
});
it("rejects a head change during pagination", async () => {
  const racing = createGitHubClient({
    ...fake,
    tokenProvider: staticToken("test-token-read"),
    fetch: (url, init) => {
      if (String(url).includes("/files?")) seed.pr.head.sha = "c".repeat(40);
      return fetch(url, init);
    },
  });
  expect(await readPullRequest(racing, slug, 7)).toMatchObject({
    ok: false,
    error: { message: "Pull request changed while listing files" },
  });
});
it("returns the head repository, which is the base repository unless the PR is from a fork", async () => {
  expect(unwrap(await readPullRequest(client, slug, 7)).headSlug).toBe(slug);
  seed.pr.head.repo = "someone/demo";
  expect(unwrap(await readPullRequest(client, slug, 7)).headSlug).toBe("someone/demo");
});
it("leaves the head repository unknown when the fork was deleted, and still reads the head", async () => {
  seed.pr.head.repo = null;
  const { headSlug, reader } = unwrap(await readPullRequest(client, slug, 7));
  expect(headSlug).toBeUndefined();
  // GitHub keeps the PR's head commit in the base repository.
  expect(new TextDecoder().decode((await reader.readFile("head", "new")) ?? undefined)).toBe(
    "after",
  );
});
it("reads a symlink to a directory or to nothing as its target, like the git change reader", async () => {
  // What the contents API returns for entries that aren't regular files. A symlink to a regular
  // file comes back as that file (type "file") and is covered above.
  const entries: Record<string, unknown> = {
    "skills-link": { type: "symlink", target: "../shared/skills", size: 16, path: "skills-link" },
    "dangling-link": { type: "symlink", target: "missing/file", size: 12, path: "dangling-link" },
    "bad-link": { type: "symlink", size: 0, path: "bad-link" },
    vendor: { type: "submodule", size: 0, path: "vendor", submodule_git_url: "https://x/y.git" },
    src: [{ type: "file", name: "a.ts", path: "src/a.ts" }],
  };
  const entryClient = createGitHubClient({
    ...fake,
    tokenProvider: staticToken("test-token-read"),
    fetch: (url, init) => {
      const name = new URL(String(url)).pathname.split("/contents/")[1];
      if (name !== undefined && name in entries)
        return Promise.resolve(Response.json(entries[name]));
      return fetch(url, init);
    },
  });
  const { reader } = unwrap(await readPullRequest(entryClient, slug, 7));
  const text = async (path: string) =>
    new TextDecoder().decode((await reader.readFile("head", path)) ?? undefined);
  expect(await text("skills-link")).toBe("../shared/skills");
  expect(await text("dangling-link")).toBe("missing/file");
  // A symlink response without a target is malformed: fail rather than report a missing file.
  await expect(reader.readFile("head", "bad-link")).rejects.toThrow();
  // Directories and submodules still have no file content.
  expect(await reader.readFile("head", "src")).toBe(null);
  expect(await reader.readFile("head", "vendor")).toBe(null);
  // Regular files are unchanged.
  expect(await text("new")).toBe("after");
});
