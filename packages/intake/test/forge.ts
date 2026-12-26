import { createHash } from "node:crypto";
import { staticToken } from "@agentrail/github";
import { createFakeGitHub, type FakePR } from "@agentrail/github/testing";
export const repo = "acme/widget";
export const sha = (letter: string) => letter.repeat(40);
export function pull(number: number): FakePR {
  return {
    number,
    title: "Fix",
    base: { ref: "main", sha: sha("b") },
    head: { ref: "fix", sha: sha("a") },
    files: [],
    user: { login: "dev", type: "User" },
  };
}

// The shared fake serves individual PRs. Add its missing open-list and closure fields in this lane.
export async function forge() {
  const pulls: FakePR[] = [];
  const fake = await createFakeGitHub({ repos: [{ slug: repo, pulls }] });
  const closed = new Map<number, boolean>();
  /** `created_at` by number; after 2026-11-25T12:00:30Z unless set. */
  const created = new Map<number, string>();
  const conditions: (string | null)[] = [];
  let failure: Response | undefined;
  const connection = {
    host: "github.example",
    baseUrl: fake.baseUrl,
    tokenProvider: staticToken("test-token-intake"),
    fetch: async (url: URL, init: RequestInit) => {
      if (url.pathname === `/repos/${repo}/pulls`) {
        const conditional = new Headers(init.headers).get("if-none-match");
        conditions.push(conditional);
        if (failure) {
          const r = failure;
          failure = undefined;
          return r;
        }
        const page = Number(url.searchParams.get("page") ?? 1);
        const open = pulls.filter((pr) => !closed.has(pr.number));
        const data = open.slice(page - 1, page).map((pr) => ({
          ...pr,
          created_at: created.get(pr.number) ?? "2026-11-25T12:01:00Z",
          html_url: `https://github.example/${repo}/pull/${pr.number}`,
          head: {
            ...pr.head,
            repo: pr.head.repo === null ? null : { full_name: pr.head.repo ?? repo },
          },
          draft: pr.draft ?? false,
          labels: pr.labels?.map((name) => ({ name })) ?? [],
        }));
        const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
        const tag = `"${open.length}-${digest}"`;
        const headers = new Headers({ etag: tag });
        if (open.length > page) {
          const next = new URL(url);
          next.searchParams.set("page", String(page + 1));
          headers.set("link", `<${next.href}>; rel="next"`);
        }
        return conditional === tag
          ? new Response(null, { status: 304, headers })
          : Response.json(data, { headers });
      }
      const response = await fetch(url, init);
      if (!response.ok) return response;
      const pr = (await response.json()) as { number: number };
      const merged = closed.get(pr.number);
      return Response.json({
        ...pr,
        state: merged === undefined ? "open" : "closed",
        merged,
        merge_commit_sha: sha("d"),
        closed_at: "2026-01-01T00:00:00Z",
      });
    },
  };
  return {
    connection,
    pulls,
    closed,
    created,
    conditions,
    close: fake.close,
    fail: (r: Response) => {
      failure = r;
    },
  };
}
