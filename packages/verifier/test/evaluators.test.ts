import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecResult } from "@agentrail/gates";
import { describe, expect, it, vi } from "vitest";
import {
  createCommandEvaluator,
  createFailToPassEvaluator,
  type ExecutionWorkspace,
  secretScanEvaluator,
} from "../src/index.ts";
import { addedLineNumbers } from "../src/secret-scan.ts";
import { decode, encode, evidenceRecorder, fakeChange, gateContext, reader } from "./harness.ts";

const exit = (code = 0): ExecResult => ({
  code,
  reason: "exit",
  stdout: "out",
  stderr: "err",
  durationMs: 12,
});
const testFile = {
  path: "test_fix.py",
  status: "modified",
  added: 2,
  removed: 1,
  binary: false,
} as const;

function fakeWorkspace() {
  const workspace = {
    verifyCommands: { test: "printf 'ok'" },
    exec: vi.fn<ExecutionWorkspace["exec"]>(async () => exit()),
    readFile: vi.fn<ExecutionWorkspace["readFile"]>(async () => null),
    writeFile: vi.fn<NonNullable<ExecutionWorkspace["writeFile"]>>(async () => {}),
    installScanner: vi.fn(async () => {}),
    reset: vi.fn<NonNullable<ExecutionWorkspace["reset"]>>(async () => {}),
    async dispose() {},
  };
  return workspace;
}

const testReport = (status: string) =>
  encode(`<testsuite><testcase classname="suite" name="example">${status}</testcase></testsuite>`);

describe("command gate", () => {
  it("renders CEL from the runner, runs in head and links both logs", async () => {
    const workspace = fakeWorkspace();
    const { evidence, stored } = evidenceRecorder();
    const outcome = await createCommandEvaluator().evaluate(
      gateContext(
        {
          kind: "command",
          enforcement: "hard_mandatory",
          run: "{{ runner.verify_commands.test }} && echo {{ 2 + 3 }}",
        },
        { workspace, evidence },
      ),
    );
    expect(outcome.result).toBe("pass");
    expect(outcome.reproduce).toBe("printf 'ok' && echo 5");
    expect(workspace.exec.mock.calls[0]?.[0]).toBe("head");
    expect(stored.map((entry) => entry.content)).toEqual(["out", "err"]);
    expect(outcome.evidence?.length).toBe(2);
  });

  it("fails on a timeout", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce({ ...exit(), code: null, reason: "timeout" });
    const outcome = await createCommandEvaluator().evaluate(
      gateContext(
        { kind: "command", enforcement: "hard_mandatory", run: "sleep 42" },
        { workspace },
      ),
    );
    expect(outcome.result).toBe("fail");
    expect(outcome.reproduce).toBe("sleep 42");
  });

  it("doesn't cut a gate short when its timeout is longer than a timer can hold", async () => {
    const workspace = fakeWorkspace();
    let aborted: boolean | undefined;
    workspace.exec.mockImplementationOnce(async (_rev, _command, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      aborted = signal?.aborted;
      return exit();
    });
    const ctx = gateContext(
      { kind: "command", enforcement: "hard_mandatory", run: "sleep 1" },
      { workspace },
    );
    const outcome = await createCommandEvaluator().evaluate({
      ...ctx,
      gate: { ...ctx.gate, timeoutMs: 30 * 24 * 60 * 60 * 1000 },
    });
    expect(aborted).toBe(false);
    expect(outcome.result).toBe("pass");
  });
});

describe("fail-to-pass gate", () => {
  const spec = { kind: "builtin.fail_to_pass", enforcement: "hard_mandatory" } as const;
  const common = {
    change: { ...fakeChange, files: [testFile] },
    reader: reader({ [testFile.path]: "test contents" }),
  };

  it("reports when the workspace lacks writeFile", async () => {
    const { writeFile: _writeFile, ...workspace } = fakeWorkspace();
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome).toMatchObject({
      result: "error",
      summary: "Fail-to-pass needs a verifier workspace with writeFile",
    });
  });

  it("projects only changed tests onto base and flags a recovery after one head rerun", async () => {
    const workspace = fakeWorkspace();
    workspace.exec
      .mockResolvedValueOnce(exit(1))
      .mockResolvedValueOnce(exit(1))
      .mockImplementationOnce(async () => {
        expect(workspace.reset).toHaveBeenCalledWith("head");
        return exit();
      });
    workspace.readFile
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(testReport(""));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("pass");
    expect(outcome.flaky).toBe(true);
    expect(outcome.findings?.map((entry) => entry.test)).toEqual([
      "suite / example",
      "suite / example",
    ]);
    expect(workspace.exec.mock.calls.map(([rev]) => rev)).toEqual(["base", "head", "head"]);
    expect(workspace.writeFile.mock.calls[0]).toEqual([
      "base",
      testFile.path,
      encode("test contents"),
    ]);
  });

  it("does not count collection errors as a failing assertion", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(2));
    workspace.readFile.mockResolvedValueOnce(testReport("<error/>"));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("error");
    expect(workspace.exec.mock.calls.length).toBe(1);
  });

  it("matches a nested pytest collection failure to passing tests in the same file", async () => {
    const workspace = fakeWorkspace();
    const path = "tests/unit/test_fix.py";
    workspace.exec.mockResolvedValueOnce(exit(2)).mockResolvedValueOnce(exit());
    workspace.readFile
      .mockResolvedValueOnce(
        encode(
          '<testsuite><testcase classname="" name="tests.unit.test_fix"><error message="collection failure"/></testcase></testsuite>',
        ),
      )
      .mockResolvedValueOnce(
        encode(
          '<testsuite><testcase classname="tests.unit.test_fix" name="test_fix"/></testsuite>',
        ),
      );
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, {
        workspace,
        change: { ...fakeChange, files: [{ ...testFile, path }] },
        reader: reader({ [path]: "from new_module import fix" }),
      }),
    );
    expect(outcome.result).toBe("pass");
  });

  it("fails when the selected tests already pass on base", async () => {
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(testReport(""));
    expect(
      await createFailToPassEvaluator().evaluate(gateContext(spec, { ...common, workspace })),
    ).toMatchObject({ result: "fail", summary: "Changed tests already pass on base" });
  });

  it("refuses oversized reports before parsing or storing them", async () => {
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(new Uint8Array(4 * 1024 * 1024 + 1));
    const { evidence, stored } = evidenceRecorder();
    expect(
      await createFailToPassEvaluator().evaluate(
        gateContext(spec, { ...common, workspace, evidence }),
      ),
    ).toMatchObject({ result: "error", summary: "Base test report exceeds the 4 MiB limit" });
    expect(stored.some((item) => item.kind === "junit")).toBe(false);
  });

  it("requires the same failing test to actually execute on head", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(1)).mockResolvedValueOnce(exit());
    workspace.readFile
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(encode('<testsuite><testcase name="different"/></testsuite>'));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("fail");
    expect(
      outcome.findings?.some((finding) => finding.message.includes("Expected a passing")),
    ).toBe(true);
  });

  it("is inconclusive when no changed test matches", async () => {
    const workspace = fakeWorkspace();
    const outcome = await createFailToPassEvaluator().evaluate(gateContext(spec, { workspace }));
    expect(outcome.result).toBe("inconclusive");
    expect(workspace.exec).not.toHaveBeenCalled();
  });
  // Runs the gate's real launcher and reproduce command in a temporary directory tree with
  // stand-in runners that print their name and the directory they run in.
  async function launcherFor(path: string, files: Record<string, string>) {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(127));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, {
        workspace,
        change: {
          ...fakeChange,
          files: [{ path, status: "added", added: 1, removed: 0, binary: false }],
        },
        reader: reader({ [path]: "func TestAdd(t *testing.T) {}", ...files }),
      }),
    );
    const command = workspace.exec.mock.calls[0]?.[1];
    if (!command || !outcome.reproduce) throw Error("the gate ran no test command");
    // The launcher starts at the checkout root and changes to the test directory itself.
    expect(command.cwd).toBe(".");
    const outer = realpathSync(mkdtempSync(join(tmpdir(), "sf-hoisted-")));
    const root = join(outer, "checkout");
    mkdirSync(root);
    const run = (argv: readonly string[], env = { PATH: "/usr/bin:/bin" }) => {
      const [shell = "", ...args] = argv;
      return spawnSync(shell, args, { cwd: join(root, command.cwd ?? "."), env, encoding: "utf8" });
    };
    return {
      outer,
      root,
      launch: (env?: { PATH: string }) => run(command.argv, env),
      reproduce: () => run(["/bin/sh", "-c", outcome.reproduce ?? ""]),
      runner(dir: string, name: string, bin = "vitest") {
        mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
        writeFileSync(
          join(dir, "node_modules/.bin", bin),
          `#!/bin/sh\necho ${name} "$(basename "$PWD")"\n`,
          { mode: 0o755 },
        );
      },
      dispose: () => rmSync(outer, { recursive: true, force: true }),
    };
  }
  const vitestPackage = { "packages/a/package.json": '{"scripts":{"test":"vitest run"}}' };

  it("finds JS test runners from the package directory up to the checkout root, nearest first", async () => {
    const t = await launcherFor("packages/a/src/add.test.js", vitestPackage);
    try {
      mkdirSync(join(t.root, "packages/a"), { recursive: true });
      // A runner above the checkout root is never used.
      t.runner(t.outer, "outside");
      expect(t.launch()).toMatchObject({ status: 127, stdout: "" });
      // Hoisted to the repository root, as npm and Bun workspaces install it.
      t.runner(t.root, "root");
      expect(t.launch().stdout).toBe("root a\n");
      expect(t.reproduce().stdout).toBe("root a\n");
      // The package's own runner wins over the hoisted one, as with `npm run`.
      t.runner(join(t.root, "packages/a"), "package");
      expect(t.launch().stdout).toBe("package a\n");
      expect(t.reproduce().stdout).toBe("package a\n");
    } finally {
      t.dispose();
    }
  });

  it("doesn't search above the checkout root when the test directory is a symlink", async () => {
    const t = await launcherFor("packages/a/src/add.test.js", vitestPackage);
    try {
      // Base has `packages/a -> .`, which checkout staging allows: packages/a is packages.
      mkdirSync(join(t.root, "packages"));
      symlinkSync(".", join(t.root, "packages/a"));
      t.runner(t.outer, "outside");
      expect(t.launch()).toMatchObject({ status: 127, stdout: "" });
      // A runner inside the checkout is still found.
      t.runner(t.root, "root");
      expect(t.launch().stdout).toBe("root a\n");
    } finally {
      t.dispose();
    }
  });

  it("refuses a test directory that resolves outside the checkout", async () => {
    const t = await launcherFor("packages/a/src/add.test.js", vitestPackage);
    try {
      mkdirSync(join(t.root, "packages"));
      symlinkSync(t.outer, join(t.root, "packages/a"));
      t.runner(t.root, "root");
      expect(t.launch()).toMatchObject({ status: 126, stdout: "" });
      expect(t.launch().stderr).toContain("is outside the checkout");
    } finally {
      t.dispose();
    }
  });

  it("keeps the image's PATH for Go tests", async () => {
    const t = await launcherFor("pkg/add_test.go", {});
    try {
      mkdirSync(join(t.root, "pkg"));
      // A JavaScript dependency directory can't supply the Go report's python3.
      t.runner(t.root, "shadow", "python3");
      t.runner(join(t.root, "pkg"), "shadow", "python3");
      expect(t.launch({ PATH: "/nonexistent" })).toMatchObject({ status: 127, stdout: "" });
    } finally {
      t.dispose();
    }
  });
});

describe("secret scan", () => {
  it("rejects a scanner location outside the files it scanned", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(3));
    workspace.readFile.mockResolvedValueOnce(encode('[{"path":"other.txt","line":1}]'));
    const file = { ...testFile, status: "added" as const };
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          change: { ...fakeChange, files: [file] },
          reader: reader({ [file.path]: "test-token-fake" }),
        },
      ),
    );
    expect(outcome).toMatchObject({
      result: "error",
      summary: "Secret scan reported an invalid source location",
    });
  });

  it("handles context, removals and Git-quoted file paths", () => {
    const diff =
      'diff --git "a/caf\\303\\251.py" "b/caf\\303\\251.py"\n' +
      '--- "a/caf\\303\\251.py"\n+++ "b/caf\\303\\251.py"\n' +
      "@@ -2,3 +2,3 @@\n context\n-removed\n+added\n context\n";
    expect(addedLineNumbers(diff, new Set(["café.py"])).get("café.py")).toEqual(new Set([3]));
    expect(() => addedLineNumbers(diff.slice(0, -10), new Set(["café.py"]))).toThrow();
  });

  it("masks all other lines and stores locations without scanner payload fields", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(3));
    workspace.readFile.mockResolvedValueOnce(
      encode('[{"path":"notes.txt","line":2,"secret":"test-token-fake"}]'),
    );
    const { evidence, stored } = evidenceRecorder();
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          evidence,
          change: {
            ...fakeChange,
            files: [{ ...testFile, path: "notes.txt", added: 1, removed: 0 }],
          },
          reader: reader(
            { "notes.txt": "unchanged\nadded\nlast\n" },
            "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,3 @@\n unchanged\n+added\n last\n",
          ),
        },
      ),
    );
    expect(workspace.writeFile.mock.calls[0]).toEqual([
      "head",
      "input/notes.txt",
      encode("\nadded\n\n"),
    ]);
    expect(outcome.result).toBe("fail");
    expect(outcome.findings?.[0]).toMatchObject({ path: "notes.txt", line: 2 });
    expect(stored.some((entry) => decode(entry.content).includes("test-token-fake"))).toBe(false);
  });
});
