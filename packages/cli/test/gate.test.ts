/**
 * `factory gate run` and `factory ledger import` end to end: the fake GitHub, a local fixture
 * repository, validate's real loader for the base `.factory/`, the local verifier, and a SQLite
 * event store (in memory, or in a state directory).
 */
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validate } from "@agentrail/contracts";
import { type AppCredentials, type CredentialStore, secret } from "@agentrail/github-app";
import { parseJsonl, projectLedger } from "@agentrail/ledger";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type FixtureRepo,
  factoryFiles,
  fakeGitHub,
  fakePull,
  fixtureRepo,
  SLUG,
  TOKEN,
  timelineFetch,
} from "../../verify/test/support.ts";
import { parseArgs } from "../src/args.ts";
import { explain } from "../src/explain.ts";
import { type GateRuntime, gateRun, judgeFrom, repoFromRemote } from "../src/gate.ts";
import { GATE_EXIT, type GateRunArgs, parseGateArgs } from "../src/gate-args.ts";
import { gateResolve } from "../src/gate-resolve.ts";
import { allEvents, ledgerImport, openLog } from "../src/ledger.ts";
import { parseLedgerArgs } from "../src/ledger-args.ts";
import { run } from "../src/main.ts";
import { tempRepo } from "./repos.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const judgeCatalog = [{ vendor: "openai", model: "reviewer" }];
const judgeEnv = (url: string) => ({
  FACTORY_JUDGE_PROXY_URL: url,
  FACTORY_JUDGE_PROXY_TOKEN: "test-token-judge",
  FACTORY_JUDGE_CATALOG: JSON.stringify(judgeCatalog),
});

describe("judge proxy URL", () => {
  for (const url of ["http://127.0.0.1:7310", "http://[::1]:80", "https://judge.example/proxy"]) {
    it(`accepts ${url}`, () => {
      expect(judgeFrom(judgeEnv(url))).toMatchObject({ catalog: judgeCatalog });
    });
  }

  for (const url of [
    "http://127.0.0.1",
    "http://localhost.example:7310",
    "ftp://localhost:7310",
    "invalid",
  ]) {
    it(`refuses ${url}`, () => {
      expect(judgeFrom(judgeEnv(url))).toEqual(expect.stringContaining("FACTORY_JUDGE_PROXY_URL"));
    });
  }
});

const LABEL = ["factory:verify"];
let repo: FixtureRepo;
let base: string;
let scratch: string;
beforeEach(async () => {
  repo = await fixtureRepo("sf-p1-12-cli-");
  base = await repo.commit(factoryFiles());
  scratch = mkdtempSync(join(tmpdir(), "sf-p1-12-cli-out-"));
});
afterEach(async () => {
  await repo.dispose();
  rmSync(scratch, { recursive: true, force: true });
});

function args(pr: number, more: Partial<GateRunArgs> = {}): GateRunArgs {
  const parsed = parseGateArgs(["run", "--pr", String(pr), "--repo", SLUG, "--isolation", "local"]);
  if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
  return { ...parsed.args, ...more };
}

function runtime(apiUrl: string, extra: Partial<GateRuntime> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const rt: GateRuntime = {
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd: scratch,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    env: { GITHUB_TOKEN: TOKEN, GITHUB_API_URL: apiUrl },
    // The fake GitHub has no issue timeline; serve one with no reopens.
    fetch: timelineFetch(new Map()),
    ...extra,
  };
  return { rt, out, err, text: () => out.join(""), errors: () => err.join("") };
}

describe("factory gate run", () => {
  it("verifies the operator's local scanner checksum before executing it", async () => {
    const local = tempRepo({ "package.json": '{"name":"demo","scripts":{"test":"exit 0"}}' });
    try {
      local.init();
      expect(run(["init", "--verify-only", "--no-editor"], { cwd: local.dir }).code).toBe(0);
      const base = local.commit();
      local.write({ "README.md": "change" });
      local.commit();
      const io = runtime("", { cwd: local.dir, env: { FACTORY_GITLEAKS_PATH: "README.md" } });
      const parsed = parseGateArgs(["run", "--base", base, "--isolation", "local"]);
      if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
      expect(await gateRun(parsed.args, io.rt)).not.toBe(0);
      expect(io.text()).toMatch(/error\s+secret_scan.*pinned .* executable checksum/);
    } finally {
      local.dispose();
    }
  }, 15_000);

  it("reads .factory/ at the base revision in --base mode, not from the head or the working tree", async () => {
    const local = tempRepo({ "package.json": '{"name":"demo","scripts":{"test":"exit 0"}}' });
    try {
      local.init();
      const bare = local.commit();
      expect(run(["init", "--verify-only", "--no-editor"], { cwd: local.dir }).code).toBe(0);
      const base = local.commit();
      // The change weakens the gate that guards it.
      const gate = ".factory/gates/protected_paths.yaml";
      const strict = readFileSync(join(local.dir, gate), "utf8");
      expect(strict).toContain("enforcement: hard_mandatory");
      local.write({ [gate]: strict.replace("hard_mandatory", "advisory") });
      local.commit();

      const gateRunJson = async (from: string) => {
        const io = runtime("", { cwd: local.dir, env: {} });
        const parsed = parseGateArgs(["run", "--base", from, "--isolation", "local", "--json"]);
        if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
        return { code: await gateRun(parsed.args, io.rt), io };
      };

      const weakened = await gateRunJson(base);
      const gates: { gate: string; enforcement: string }[] = JSON.parse(weakened.io.text()).gates;
      expect(gates.find((g) => g.gate === "protected_paths")?.enforcement).toBe("hard_mandatory");
      expect(weakened.io.errors()).toContain("the gates are read at");

      const none = await gateRunJson(bare);
      expect(none.code).toBe(GATE_EXIT.usage);
      expect(none.io.errors()).toContain("has no .factory/ directory");
    } finally {
      local.dispose();
    }
  }, 30_000);

  it("runs gates in a remote-less repo whose folder name has spaces, and explains one it can't fetch", async () => {
    const local = tempRepo(
      { "package.json": '{"name":"demo","scripts":{"test":"exit 0"}}' },
      "my repo ",
    );
    try {
      local.init();
      expect(run(["init", "--verify-only", "--no-editor"], { cwd: local.dir }).code).toBe(0);
      const base = local.commit();
      // Run from the folder renamed with `suffix`, then put it back for dispose().
      const gate = async (suffix: string) => {
        const dir = local.dir + suffix;
        renameSync(local.dir, dir);
        try {
          const io = runtime("", { cwd: dir, env: {} });
          const parsed = parseGateArgs(["run", "--base", base, "--isolation", "local", "--json"]);
          if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
          await gateRun(parsed.args, io.rt);
          return io;
        } finally {
          renameSync(dir, local.dir);
        }
      };
      expect(JSON.parse((await gate("")).text()).repo).toMatch(/^local\/my-repo-\w+$/);
      expect(JSON.parse((await gate(" ")).text()).repo).toMatch(/^local\/my-repo-\w+-$/);
      // `::` reads as a Git remote helper, so the fetch is refused: with its reason, not [object Object].
      expect((await gate("::x")).errors()).toContain(
        "only local paths and HTTPS clone URLs are fetched",
      );
    } finally {
      local.dispose();
    }
  }, 30_000);

  it("runs a gate on a container-only secondary runner with --isolation local, as baseline does", async () => {
    const local = tempRepo({ "package.json": '{"name":"demo","scripts":{"test":"exit 0"}}' });
    try {
      local.init();
      expect(run(["init", "--verify-only", "--no-editor"], { cwd: local.dir }).code).toBe(0);
      const workflow = ".factory/workflows/verify.pull-request.yaml";
      local.write({
        ".factory/runners/lint.yaml": `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: lint }
spec: { isolation: [container] }
`,
        ".factory/gates/lint.yaml": `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: lint }
spec: { kind: command, runner: lint, run: "exit 0", timeout: 1m, enforcement: hard_mandatory }
`,
        [workflow]: readFileSync(join(local.dir, workflow), "utf8").replace(
          "        - tests",
          "        - tests\n        - lint",
        ),
      });
      const base = local.commit();
      local.write({ "README.md": "change" });
      local.commit();
      const io = runtime("", { cwd: local.dir, env: {} });
      const parsed = parseGateArgs(["run", "--base", base, "--isolation", "local", "--json"]);
      if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
      await gateRun(parsed.args, io.rt);
      const gates: { gate: string; result: string }[] = JSON.parse(io.text()).gates;
      expect(gates.find((g) => g.gate === "lint")?.result).toBe("pass");
    } finally {
      local.dispose();
    }
  }, 30_000);

  it("reports a remote HTTP judge proxy as a configuration error before any request", async () => {
    let requests = 0;
    const apiUrl = "https://forge.example.test";
    const io = runtime(apiUrl, {
      env: { GITHUB_TOKEN: TOKEN, GITHUB_API_URL: apiUrl, ...judgeEnv("http://judge.example") },
      fetch: async () => {
        requests++;
        throw new Error("unexpected request");
      },
    });
    expect(await gateRun(args(3), io.rt)).toBe(GATE_EXIT.usage);
    expect(io.errors()).toContain("FACTORY_JUDGE_PROXY_URL");
    expect(requests).toBe(0);
  });

  it("exits 0 when satisfied, writes the ledger entry and the job summary", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 3, base, head, labels: LABEL }),
    ]);
    try {
      const summary = join(scratch, "summary.md");
      const io = runtime(gh.fake.baseUrl);
      io.rt.env = {
        ...io.rt.env,
        GITHUB_RUN_ID: "4242",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_REPOSITORY: SLUG,
        GITHUB_STEP_SUMMARY: summary,
      };
      const code = await gateRun(args(3, { ledgerOut: "out/ledger.jsonl" }), io.rt);
      expect(io.errors()).toBe("");
      expect(code).toBe(GATE_EXIT.satisfied);
      expect(io.text()).toContain("PR #3 satisfied");
      expect(io.text()).toMatch(/pass\s+tests \(hard_mandatory\)/);

      const parsed = parseJsonl(readFileSync(join(scratch, "out/ledger.jsonl"), "utf8"));
      expect(parsed.problems).toEqual([]);
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.entries[0]).toMatchObject({
        verifyOnly: true,
        outcome: { value: "pending" },
        provenance: {
          kind: "github_action",
          node: "gha-4242-2",
          repo: SLUG,
          workflowRunId: 4242,
          workflowRunAttempt: 2,
        },
      });
      expect(readFileSync(summary, "utf8")).toContain("## Ready for review: 3 of 3 required");
      expect(gh.seed.checks?.[0]).toMatchObject({
        conclusion: "success",
        details_url: `https://github.com/${SLUG}/actions/runs/4242`,
      });
    } finally {
      await gh.close();
    }
  });

  it("finalizes an Action ledger and records a closure in SQLite through the CLI", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 3, base, head, labels: LABEL }),
    ]);
    try {
      const { rt } = runtime(gh.fake.baseUrl);
      rt.env = { ...rt.env, GITHUB_RUN_ID: "4242", GITHUB_REPOSITORY: SLUG };
      expect(await gateRun(args(3, { stateDir: "state", ledgerOut: "ledger.jsonl" }), rt)).toBe(0);
      const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
      const exec = promisify(execFile);
      const resolve = (...extra: string[]) =>
        exec(process.execPath, [bin, "gate", "resolve", ...extra], { cwd: scratch });
      expect((await resolve("--help")).stdout).toContain("gate resolve");
      expect(
        parseArgs(["gate", "resolve", "--repo", SLUG, "--pr", "3", "--outcome", "open"]),
      ).toMatchObject({ command: "error" });
      const flags = ["--repo", SLUG, "--pr", "3"];
      await resolve(...flags, "--outcome", "merged", "--ledger-out", "ledger.jsonl");
      const path = join(scratch, "ledger.jsonl");
      const bytes = readFileSync(path, "utf8");
      expect(parseJsonl(bytes)).toMatchObject({
        problems: [],
        entries: [
          {
            outcome: { value: "accepted_untouched", basis: "change_merged" },
            provenance: { kind: "github_action" },
          },
        ],
      });
      await resolve(...flags, "--outcome", "merged", "--ledger-out", "ledger.jsonl");
      expect(readFileSync(path, "utf8")).toBe(bytes);

      await resolve(...flags, "--outcome", "closed", "--store", "state/factory.sqlite");
      const log = await openLog(rt, join(scratch, "state"));
      try {
        const events = await allEvents(log.source);
        expect(events.filter(({ type }) => type === "change.resolved")).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({
              resolution: "closed",
              observedVia: "action",
              headSha: head,
            }),
          }),
        ]);
        expect(projectLedger(events)[0]?.outcome.value).toBe("rejected");
      } finally {
        await log.close();
      }
    } finally {
      await gh.close();
    }
  }, 20_000);

  it("compares a JSONL merge head to the local verification without writing SQLite", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const changed = await repo.commit({ "src/app.txt": "three\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 3, base, head, labels: LABEL }),
    ]);
    try {
      const { rt } = runtime(gh.fake.baseUrl);
      expect(
        await gateRun(args(3, { stateDir: ".factory-local", ledgerOut: "ledger.jsonl" }), rt),
      ).toBe(0);
      const original = readFileSync(join(scratch, "ledger.jsonl"), "utf8");
      for (const [headSha, value, edits] of [
        [head, "accepted_untouched", 0],
        [changed, "accepted_after_edits", 1],
      ] as const) {
        const ledgerOut = `${value}.jsonl`;
        const path = join(scratch, ledgerOut);
        writeFileSync(path, original);
        expect(
          await gateResolve(
            { repo: SLUG, pr: 3, outcome: "merged", ledgerOut, headSha },
            {
              ...rt,
              openStore(path, options) {
                expect(options).toEqual({ readOnly: true });
                return openSqlite(sqliteOpen, path, options);
              },
            },
          ),
        ).toBe(0);
        expect(parseJsonl(readFileSync(path, "utf8"))).toMatchObject({
          problems: [],
          entries: [{ outcome: { value, edits } }],
        });
      }
    } finally {
      await gh.close();
    }
  }, 20_000);

  it("exits 1 on a failed mandatory gate, 0 for a skipped PR, 3 for a base that doesn't validate", async () => {
    const touchesCi = await repo.commit({ ".github/workflows/x.yml": "on: push\n" });
    await repo.checkout(base);
    const plain = await repo.commit({ "src/app.txt": "two\n" });
    await repo.checkout(base);
    const brokenBase = await repo.commit({
      ".factory/workflows/verify.pull-request.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: verify.pull-request, version: 1 }
spec:
  stages: [{ id: verify, kind: gate, gates: [diff_limits] }]
  gates:
    diff_limits: { kind: builtin.diff_limits, max_files: many, enforcement: hard_mandatory }
`,
    });
    const brokenHead = await repo.commit({ "src/app.txt": "three\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 4, base, head: touchesCi, labels: LABEL }),
      await fakePull(repo, { number: 5, base, head: plain }),
      await fakePull(repo, { number: 6, base: brokenBase, head: brokenHead, labels: LABEL }),
    ]);
    try {
      let io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(4), io.rt)).toBe(GATE_EXIT.failed);
      expect(io.text()).toMatch(/fail\s+protected_paths/);

      io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(5), io.rt)).toBe(GATE_EXIT.satisfied);
      expect(io.text()).toContain("skipped (no_matching_source)");

      io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(6, { json: true }), io.rt)).toBe(GATE_EXIT.error);
      const result = JSON.parse(io.text());
      expect(result.ok).toBe(false);
      expect(result.error).toContain("does not validate");
    } finally {
      await gh.close();
    }
  });

  it("evaluates an intake source's `when` against the PR", async () => {
    await repo.checkout(base);
    const sameRepoOnly = await repo.commit(
      factoryFiles({
        ".factory/factory.yaml": (factoryFiles()[".factory/factory.yaml"] as string).replace(
          "admission: { ignore_bots: false }",
          `admission: { ignore_bots: false }\n        when: "!pr.isFork"`,
        ),
      }),
    );
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, {
        number: 9,
        base: sameRepoOnly,
        head,
        labels: LABEL,
        headRepo: "someone/widgets",
      }),
    ]);
    try {
      const io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(9), io.rt)).toBe(GATE_EXIT.satisfied);
      expect(io.text()).toContain("skipped (no_matching_source)");
      expect(io.text()).toContain("source verify_prs's `when` isn't true");
    } finally {
      await gh.close();
    }
  });

  it("exits 2 without credentials or with a bad command line", async () => {
    const io = runtime("http://127.0.0.1:9");
    io.rt.env = {};
    expect(await gateRun(args(1), io.rt)).toBe(GATE_EXIT.usage);
    expect(io.errors()).toContain("GITHUB_TOKEN");
    expect(parseArgs(["gate", "run"])).toMatchObject({ command: "error" });
    expect(parseArgs(["gate", "run", "--pr", "x"])).toMatchObject({ command: "error" });
    expect(parseArgs(["gate", "run", "--pr", "3", "--isolation", "vm"])).toMatchObject({
      command: "error",
    });
    expect(parseArgs(["gate", "run", "--pr", "3", "--rerun=yes"])).toMatchObject({
      command: "error",
    });
    expect(parseArgs(["gate", "nope"])).toMatchObject({ command: "error" });
    expect(
      parseArgs(["gate", "run", "--pr=12", "--ledger-out=x.jsonl", "--state-dir", "s"]),
    ).toMatchObject({
      command: "gate",
      args: { pr: 12, ledgerOut: "x.jsonl", stateDir: "s", isolation: "docker", rerun: false },
    });
    expect(parseLedgerArgs(["import"])).toMatchObject({ ok: false });
    expect(parseArgs(["ledger", "import", "a.jsonl", "--state-dir=s"])).toMatchObject({
      command: "ledger",
      args: { file: "a.jsonl", stateDir: "s" },
    });
  });

  it("keeps a state directory: a verified head exits with its earlier outcome unless --rerun", async () => {
    const head = await repo.commit({ "status.txt": "broken\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 7, base, head, labels: LABEL }),
    ]);
    try {
      const state = join(scratch, "state");
      let io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(7, { stateDir: state }), io.rt)).toBe(GATE_EXIT.failed);
      expect(existsSync(join(state, "factory.sqlite"))).toBe(true);
      expect(readFileSync(join(state, ".gitignore"), "utf8")).toContain("*");

      io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(7, { stateDir: state }), io.rt)).toBe(GATE_EXIT.failed);
      expect(io.text()).toContain("skipped (already_verified)");
      expect(gh.seed.checks).toHaveLength(1);

      io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(7, { stateDir: state, rerun: true }), io.rt)).toBe(
        GATE_EXIT.failed,
      );
      expect(gh.seed.checks).toHaveLength(2);
    } finally {
      await gh.close();
    }
  });

  it("explains a stored verification from its original base after the workflow is removed", async () => {
    const head = await repo.commit({ ".factory/workflows/verify.pull-request.yaml": null });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 10, base, head, labels: LABEL }),
    ]);
    try {
      const stateDir = join(scratch, "state");
      const io = runtime(gh.fake.baseUrl);
      expect(await gateRun(args(10, { stateDir, ledgerOut: "ledger.jsonl" }), io.rt)).toBe(
        GATE_EXIT.failed,
      );
      const [entry] = parseJsonl(readFileSync(join(scratch, "ledger.jsonl"), "utf8")).entries;
      if (!entry) throw new Error("Missing verification ledger entry");
      const explained = runtime(gh.fake.baseUrl, { cwd: repo.dir });
      expect(
        await explain({ subject: entry.runId, dir: undefined, stateDir, json: true }, explained.rt),
      ).toBe(0);
      const report = JSON.parse(explained.text());
      expect(report.run).toMatchObject({
        revision: base,
        workflowUnchanged: true,
        configUnchanged: true,
      });
      expect(report.values).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            section: "stages",
            path: "verify.runner",
            value: "fixture",
            origin: expect.objectContaining({ file: ".factory/factory.yaml", role: "factory" }),
          }),
          expect.objectContaining({
            section: "gates",
            path: "diff_limits.max_files",
            value: 20,
            origin: expect.objectContaining({
              file: ".factory/workflows/verify.pull-request.yaml",
            }),
          }),
        ]),
      );
    } finally {
      await gh.close();
    }
  });

  it("verifies a merged-results MR by its source tip, not the merge commit (GitLab template)", async () => {
    // docs/examples/gitlab-ci/.gitlab-ci.yml passes CI_MERGE_REQUEST_SOURCE_BRANCH_SHA as --head when
    // set: the diff is base..head as trees, so a merge commit also carries the target's changes.
    const source = await repo.commit({ "src/app.txt": "two\n" });
    await repo.checkout(base);
    const target = await repo.commit({ ".github/workflows/x.yml": "on: push\n" });
    await repo.checkout(source);
    await repo.git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "merge",
      "--no-ff",
      "-m",
      "merged result",
      target,
    ]);
    const merge = (await repo.git(["rev-parse", "HEAD"])).trim();
    const local = async (head: string) => {
      const parsed = parseGateArgs(["run", "--base", base, "--head", head, "--isolation", "local"]);
      if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
      const io = runtime("", { cwd: repo.dir });
      return { code: await gateRun(parsed.args, io.rt), text: io.text() };
    };

    const merged = await local(merge);
    expect(merged.code).toBe(GATE_EXIT.failed);
    expect(merged.text).toMatch(/fail\s+protected_paths/);

    const tip = await local(source);
    expect(tip.text).toMatch(/pass\s+protected_paths/);
    expect(tip.code).toBe(GATE_EXIT.satisfied);
  }, 20_000);

  it("takes the repo from the origin remote, and authenticates as a stored GitHub App", async () => {
    expect(repoFromRemote("https://github.com/acme/widgets.git")).toBe("acme/widgets");
    expect(repoFromRemote("git@github.com:acme/widgets.git")).toBe("acme/widgets");
    expect(repoFromRemote("ssh://git@github.com/acme/widgets")).toBe("acme/widgets");
    expect(repoFromRemote("not a url")).toBeUndefined();

    const head = await repo.commit({ "src/app.txt": "two\n" });
    await repo.git(["remote", "add", "origin", `https://github.com/${SLUG}.git`]);
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 8, base, head, labels: LABEL }),
    ]);
    try {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const app: AppCredentials = {
        host: "github.com",
        webBaseUrl: "https://github.com",
        apiBaseUrl: gh.fake.baseUrl,
        id: 99,
        slug: "agentrail-factory-test",
        name: "agentrail-factory-test",
        clientId: "Iv1.test",
        owner: { login: "acme", type: "Organization" },
        htmlUrl: "https://github.com/apps/agentrail-factory-test",
        permissions: { checks: "write" },
        events: [],
        createdAt: "2026-11-24T00:00:00Z",
        installationId: 1234,
        privateKey: secret(privateKey.export({ type: "pkcs1", format: "pem" }).toString()),
        webhookSecret: null,
        clientSecret: secret("test-secret-client"),
      };
      const { privateKey: _k, webhookSecret: _w, clientSecret: _c, ...summary } = app;
      const store: CredentialStore = {
        put: async () => ({ ok: true, value: undefined }),
        get: async () => ({ ok: true, value: app }),
        list: async () => ({ ok: true, value: { apps: [summary], problems: [] } }),
        delete: async () => ({ ok: true, value: false }),
      };
      const io = runtime(gh.fake.baseUrl, { cwd: repo.dir, credentials: () => store });
      io.rt.env = { GITHUB_API_URL: gh.fake.baseUrl };
      const parsed = parseGateArgs(["run", "--pr", "8", "--isolation", "local"]);
      if (parsed === "help" || !parsed.ok) throw new Error("bad args");
      expect(await gateRun(parsed.args, io.rt)).toBe(GATE_EXIT.satisfied);
      expect(gh.fake.requests.some((r) => r.path === "/app/installations/1234/access_tokens")).toBe(
        true,
      );
      expect(gh.seed.checks?.[0]?.conclusion).toBe("success");
    } finally {
      await gh.close();
    }
  });
});

describe("llm_judge in --base mode", () => {
  const AI_REVIEW = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: verify.pull-request, domain: software, version: 1 }
spec:
  stages:
    - { id: verify, kind: gate, gates: [protected_paths, ai_review] }
  gates:
    ai_review: { kind: llm_judge, rubric: rubrics/code.md, model: "openai/*", enforcement: advisory }
`;
  const findings = [
    { severity: "low", message: "Rename this.", path: null, line: null },
    ...Array.from({ length: 11 }, (_, i) => ({
      severity: "medium",
      message: `Medium ${i + 1}.`,
      path: null,
      line: null,
    })),
    {
      severity: "high",
      message: `Bad\u001b[2J\u202e\nkey ${"x".repeat(400)}`,
      path: "README.md",
      line: 1,
    },
  ];
  let local: ReturnType<typeof tempRepo>;
  let judgeBase: string;
  let requests: { url: string | undefined; authorization: string | undefined }[];
  let server: ReturnType<typeof createServer>;
  let proxyUrl: string;
  let answer: { verdict: string; confidence: number; findings: unknown[] };

  beforeEach(async () => {
    answer = { verdict: "fail", confidence: 0.9, findings };
    local = tempRepo({ "package.json": '{"name":"demo","scripts":{"test":"exit 0"}}' });
    local.init();
    expect(run(["init", "--verify-only", "--no-editor"], { cwd: local.dir }).code).toBe(0);
    local.write({
      ".factory/workflows/verify.pull-request.yaml": AI_REVIEW,
      ".factory/rubrics/code.md": "Is the change correct?\n",
    });
    judgeBase = local.commit();
    local.write({ "README.md": "change\n" });
    local.commit();
    requests = [];
    // Stands in for the model proxy; no model is called.
    server = createServer((req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization });
      const content = JSON.stringify(answer);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    proxyUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    local.dispose();
  });

  const gate = async (env: GateRuntime["env"], ...more: string[]) => {
    const io = runtime("", { cwd: local.dir, env });
    const parsed = parseGateArgs(["run", "--base", judgeBase, "--isolation", "local", ...more]);
    if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
    return { code: await gateRun(parsed.args, io.rt), io };
  };

  it("skips the judge when none is configured", async () => {
    const { code, io } = await gate({});
    expect(code).toBe(GATE_EXIT.satisfied);
    expect(io.text()).toMatch(/skipped\s+ai_review \(advisory\): requires a GitHub PR or judge/);
    expect(requests).toEqual([]);
  }, 30_000);

  it("refuses a partly configured judge", async () => {
    const { code, io } = await gate({ FACTORY_JUDGE_PROXY_URL: proxyUrl });
    expect(code).toBe(GATE_EXIT.usage);
    expect(io.errors()).toContain("FACTORY_JUDGE_PROXY_TOKEN");
    expect(requests).toEqual([]);
  }, 30_000);

  it("runs a configured judge and prints its most severe findings, cleaned and capped", async () => {
    const { code, io } = await gate(judgeEnv(proxyUrl));
    expect(code).toBe(GATE_EXIT.satisfied);
    expect(requests).toEqual([
      { url: "/openai/v1/chat/completions", authorization: "Bearer test-token-judge" },
    ]);
    expect(io.text()).toMatch(/fail\s+ai_review \(advisory\): judge: fail .*13 findings/);
    const shown = io.text().split("\n    ").slice(1);
    expect(shown).toHaveLength(11);
    expect(shown[0]).toMatch(/^\[high\] README\.md:1: Bad \[2J key x+…$/);
    expect(shown[9]).toBe("[medium] Medium 9.");
    expect(shown[10]).toBe("… and 3 more (--json lists them all)\n");
  }, 30_000);

  it("lists every finding in --json", async () => {
    const { io } = await gate(judgeEnv(proxyUrl), "--json");
    const gates: { gate: string; result: string; findings?: unknown[] }[] = JSON.parse(
      io.text(),
    ).gates;
    expect(gates.find((g) => g.gate === "ai_review")).toMatchObject({ result: "fail" });
    expect(gates.find((g) => g.gate === "ai_review")?.findings).toHaveLength(13);
    expect(gates.find((g) => g.gate === "protected_paths")).not.toHaveProperty("findings");
  }, 30_000);

  it("lists no findings in --json as an empty list, and none for a judge that didn't run", async () => {
    answer = { verdict: "pass", confidence: 0.9, findings: [] };
    const review = async (env: GateRuntime["env"]) => {
      const { io } = await gate(env, "--json");
      const { gates } = JSON.parse(io.text()) as { gates: { gate: string }[] };
      return gates.find((g) => g.gate === "ai_review");
    };
    expect(await review(judgeEnv(proxyUrl))).toMatchObject({ result: "pass", findings: [] });
    expect(await review({})).not.toHaveProperty("findings");
  }, 60_000);
});

describe("gate run mode-specific flags", () => {
  const sha = "a".repeat(40);
  it("rejects --pr-only flags in --base mode, in both orders and with =values", () => {
    const prOnly: Array<[string[], string]> = [
      [["--ledger-out", "report.jsonl"], "--ledger-out"],
      [["--state-dir", "state"], "--state-dir"],
      [["--rerun"], "--rerun"],
      [["--app", "my-app"], "--app"],
    ];
    for (const [flagArgs, flag] of prOnly) {
      for (const argv of [
        ["run", "--base", "main", ...flagArgs],
        ["run", ...flagArgs, "--base", "main"],
      ]) {
        const parsed = parseGateArgs(argv);
        expect(parsed, argv.join(" ")).toMatchObject({ ok: false });
        if (parsed !== "help" && !parsed.ok) {
          expect(parsed.message).toContain(flag);
          expect(parsed.message).toContain("--pr");
        }
      }
      const [first, second] = flagArgs;
      const inline = second === undefined ? `${first}=yes` : `${first}=${second}`;
      const parsed = parseGateArgs(["run", "--base=main", inline]);
      expect(parsed, inline).toMatchObject({ ok: false });
      if (parsed !== "help" && !parsed.ok) expect(parsed.message).toContain(flag);
      // The same flags are valid at the CLI level in --pr mode.
      expect(parseArgs(["gate", "run", "--base", "main", ...flagArgs])).toMatchObject({
        command: "error",
      });
    }
  });

  it("rejects --workflow in --pr mode", () => {
    for (const argv of [
      ["run", "--pr", "3", "--workflow", "verify.pull-request"],
      ["run", "--workflow", "verify.pull-request", "--pr", "3"],
      ["run", "--pr=3", "--workflow=verify.pull-request"],
    ]) {
      const parsed = parseGateArgs(argv);
      expect(parsed, argv.join(" ")).toMatchObject({ ok: false });
      if (parsed !== "help" && !parsed.ok) {
        expect(parsed.message).toContain("--workflow");
        expect(parsed.message).toContain("--base");
      }
    }
  });

  it("keeps valid per-mode combinations and the verify-only doc examples parsing", () => {
    const valid: string[][] = [
      // docs/verify-only.md local examples
      ["run", "--base", "main"],
      ["run", "--base", "main", "--head", "feature/cache"],
      ["run", "--base", "main", "--isolation", "local"],
      ["run", "--base", "main", "--workflow", "verify.pull-request", "--json"],
      // docs/verify-only.md PR example
      [
        "run",
        "--pr",
        "913",
        "--ledger-out",
        "ledger.jsonl",
        "--state-dir",
        ".factory-local",
        "--head",
        sha,
        "--rerun",
        "--app",
        "my-app",
      ],
      ["run", "--pr", "3", "--head", sha],
      ["run", "--base", "main", "--head", "HEAD", "--repo", "acme/widgets"],
      // docs/examples/gitlab-ci/.gitlab-ci.yml
      ["run", "--base", sha, "--head", sha, "--isolation", "docker", "--json"],
    ];
    for (const argv of valid) {
      const parsed = parseGateArgs(argv);
      expect(parsed === "help" ? undefined : parsed.ok, argv.join(" ")).toBe(true);
    }
  });
});

describe("factory ledger import", () => {
  it("imports an Action's ledger file once, however often it runs", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 9, base, head, labels: LABEL }),
    ]);
    let exported: string;
    try {
      const io = runtime(gh.fake.baseUrl);
      io.rt.env = { ...io.rt.env, GITHUB_RUN_ID: "77", GITHUB_REPOSITORY: SLUG };
      expect(await gateRun(args(9, { ledgerOut: "ledger.jsonl" }), io.rt)).toBe(0);
      exported = readFileSync(join(scratch, "ledger.jsonl"), "utf8");
    } finally {
      await gh.close();
    }
    // A bad line is reported, not fatal.
    writeFileSync(join(scratch, "ledger.jsonl"), `${exported}not json\n`);

    const state = join(scratch, "laptop");
    const rt = runtime("http://127.0.0.1:9").rt;
    const report = (lines: string[]) => ({
      ...rt,
      out: (t: string) => lines.push(t),
      err: (t: string) => lines.push(t),
    });
    const first: string[] = [];
    expect(
      await ledgerImport({ file: "ledger.jsonl", stateDir: state, json: false }, report(first)),
    ).toBe(0);
    expect(first.join("")).toContain("1 added, 0 updated, 0 unchanged, 1 bad line");
    const second: string[] = [];
    expect(
      await ledgerImport({ file: "ledger.jsonl", stateDir: state, json: true }, report(second)),
    ).toBe(0);
    expect(JSON.parse(second.at(-1) as string)).toMatchObject({
      added: [],
      unchanged: [expect.any(String)],
    });

    const log = await openLog(rt, state);
    try {
      const events = await allEvents(log.source);
      expect(events.filter((e) => e.type === "ledger.entry_imported")).toHaveLength(1);
      for (const e of events) expect(validate("Event", e).ok).toBe(true);
      const [entry] = parseJsonl(exported).entries;
      expect(projectLedger(events)).toEqual([entry]);
    } finally {
      await log.close();
    }

    writeFileSync(join(scratch, "junk.jsonl"), "nope\n");
    const junk: string[] = [];
    expect(
      await ledgerImport({ file: "junk.jsonl", stateDir: state, json: false }, report(junk)),
    ).toBe(1);
    expect(
      await ledgerImport({ file: "missing.jsonl", stateDir: state, json: false }, report([])),
    ).toBe(2);
  });
});
