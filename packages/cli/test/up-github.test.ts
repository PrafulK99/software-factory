/** The repository resolver pins a pull request work item from its params (#380). */
import { createGitHubClient, staticToken } from "@agentrail/github";
import { describe, expect, it } from "vitest";
import { repoResolver } from "../src/up-github.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const params = {
  pr_number: 7,
  base_ref: "main",
  base_sha: BASE,
  head_ref: "--upload-pack=evil",
  head_sha: HEAD,
  is_fork: true,
  draft: false,
};

function resolver() {
  const urls: string[] = [];
  const github = createGitHubClient({
    tokenProvider: staticToken("test-token-fake"),
    fetch: async (input) => {
      const url = String(input);
      urls.push(url);
      const body = url.endsWith("/repos/acme/app")
        ? { default_branch: "main" }
        : { object: { sha: "c".repeat(40) } };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { urls, resolve: repoResolver(github, "github.com") };
}

const item = (type: string, p: Record<string, unknown> = params) => ({
  source: { type },
  params: p,
});
const signal = new AbortController().signal;

describe("repoResolver", () => {
  for (const type of ["github.pull_request_opened", "github.pull_request_synchronized"]) {
    it(`pins ${type} from its params without a GitHub request`, async () => {
      const r = resolver();
      expect(await r.resolve("acme/app", signal, item(type))).toEqual({
        ok: true,
        value: {
          cloneUrl: "https://github.com/acme/app.git",
          baseRef: "main",
          baseSha: BASE,
          head: { ref: "refs/pull/7/head", sha: HEAD },
        },
      });
      expect(r.urls).toEqual([]);
    });
  }

  const invalid: [string, Record<string, unknown>][] = [
    ["pr_number 0", { ...params, pr_number: 0 }],
    ["pr_number negative", { ...params, pr_number: -1 }],
    ["pr_number fractional", { ...params, pr_number: 1.5 }],
    ["pr_number unsafe", { ...params, pr_number: 2 ** 53 }],
    ["pr_number a string", { ...params, pr_number: "7" }],
    ["short base_sha", { ...params, base_sha: "abc" }],
    ["uppercase head_sha", { ...params, head_sha: "B".repeat(40) }],
    ["missing head_sha", { ...params, head_sha: undefined }],
    ["empty base_ref", { ...params, base_ref: "" }],
    ["missing base_ref", { ...params, base_ref: undefined }],
  ];
  for (const [name, p] of invalid) {
    it(`fails closed on ${name}`, async () => {
      const r = resolver();
      const result = await r.resolve("acme/app", signal, item("github.pull_request_opened", p));
      expect(result).toMatchObject({
        ok: false,
        error: { code: "pull_request_invalid", retryable: false },
      });
      expect(r.urls).toEqual([]);
    });
  }

  it("keeps the default-branch lookup for other work items and for none", async () => {
    for (const workItem of [item("github.pull_request"), item("github.issue"), undefined]) {
      const r = resolver();
      const result = await r.resolve("acme/app", signal, workItem);
      expect(result).toEqual({
        ok: true,
        value: {
          cloneUrl: "https://github.com/acme/app.git",
          baseRef: "main",
          baseSha: "c".repeat(40),
        },
      });
      expect(r.urls).toHaveLength(2);
    }
  });
});
