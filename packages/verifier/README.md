# Verifier sandbox and execution gates

`@agentrail/verifier` implements the execution-tier gate contract. Pass
`createVerifierProvider({ evidence, resolveRunner, gitAuth })` to the gate engine and
register `createCommandEvaluator()`, `createFailToPassEvaluator()` and
`secretScanEvaluator`.

## Isolation and checkouts

- **Docker by default.** The provider stages the revisions once per pass workspace
  and supplies an isolated workspace through `forGate`. Containers start when
  a gate first accesses a revision. Fail-to-pass uses separate containers for
  base, head and any head rerun. The default is a small, digest-pinned
  `python:3.13-slim` image that provides the verifier's file-transfer tools
  without bundling project toolchains. Real repositories need a runner image
  with Python 3.12+, the project's tools and its test dependencies. For example,
  this repository needs Bun and Node 24. Supply `resolveRunner(name)` to load the
  trusted runner spec. The gate's runner takes precedence over the pass runner.
  Resolve devcontainers to images before calling the provider. Verifier
  containers run as UID/GID 65534 with capabilities dropped and
  no-new-privileges enabled. They default to two CPUs, 2 GiB of memory, and 512
  processes. Runner resource settings can override CPU and memory. A
  programmatic runner resolver can also set `resources.pids`.
- **Local is direct execution.** Set `isolation: "local"` explicitly for trusted
  fixtures or CI jobs. This uses temporary directories and separate process
  groups on the host. The process can access the host filesystem and network at
  the worker's privilege level. It requires Python 3.12+ and the tools on the
  worker's PATH.
- The reference Docker adapter disables networking by default. A runner's
  nonempty egress list requires an injected `sandboxProvider` that enforces the
  list. The reference Docker and local adapters reject such configurations.
  Runner `setup` runs once in each staged checkout, so the runner can link tools
  or prepare dependencies already in the image. Secret scanning skips setup and
  uses a dedicated input directory containing only the material to scan.

The provider initializes a temporary Git object store on the host, fetches
the two full commit IDs, then transfers tar snapshots of the tracked trees.
It overrides Git's release export attributes to preserve tracked files and
their contents. Each revision gets the base commit's `.factory/` directory
before any runner setup. The snapshots omit Git metadata, untracked files,
submodule contents, and symlinks with absolute targets or parent traversals.
Omitted symlinks are noted in evidence. The source can be a local path or a direct HTTPS Git endpoint
supporting fetch by commit ID. HTTPS authentication comes from
`gitAuth(url, signal)` as an `{ authorization }` header value. It is available
only to the host Git fetch process. Redirects, ambient Git configuration and
interactive credential prompts are disabled. The engine disposes gate workspaces
after each attempt and the pass workspace after the execution tier. Disposing
the pass workspace removes the temporary Git store and any remaining containers.
On startup, the provider reaps marked resources from dead local owner processes
with the same name prefix. Docker also removes verifier containers when their
in-container lifetime ends.

## Gate decisions

- **`command`** executes the `run` string with `/bin/sh -c` in head. CEL
  interpolations support scalars and include
  `{{ runner.verify_commands.<name> }}`. An integration may supply additional
  trusted bindings through `createCommandEvaluator({ bindings })`. The
  interpolated text becomes shell source. Exit 0 passes, any other code or a
  timeout fails, and transport problems return an error. Exit 126 or 127 includes
  a hint to configure a runner image with the repository's tools. The rendered
  command is the reproduce command.
- **`builtin.fail_to_pass`** selects changed JavaScript and TypeScript
  `*.test.*`, `*.spec.*` and `__tests__` files, pytest's `test_*.py` and
  `*_test.py`, and Go's `*_test.go`. The evaluator factory accepts
  `testGlobs` and a `javascriptFramework` override. The v1beta1 gate
  has no discovery options. JS framework detection uses the nearest applicable
  package manifest and recognizes test scripts, Vitest or Jest dependencies,
  and Bun package-manager declarations. JS tools can come from
  `node_modules/.bin` in the test's package directory or any parent up to the
  checkout root, nearest first (so runners hoisted to a workspace root are
  found, as with `npm run`), or from the image PATH. The gate uses the workspace's
  `writeFile` to copy just the selected head tests to base and runs them against
  base code. A workspace without `writeFile` returns an error.
  Baseline assertion failures must pass by identity on head. A pytest or
  Vitest test that could not load on base must pass in the same file on head,
  and a Go test package that failed to build must run a selected test
  successfully on head. All executed head tests must pass.
  A head assertion failure gets one rerun in a clean
  checkout. Recovery marks the gate flaky. Missing tests yield inconclusive
  and missing or malformed reports yield an error. Vitest, Bun, Jest and pytest
  supply JUnit XML. Go supplies `go test -json` records filtered by test names
  declared in changed files. Both report formats are retained as evidence up
  to 4 MiB per report. Oversized reports produce an error.
- **`builtin.secret_scan`** supplies only the added lines of modified or
  renamed text files, at their original line offsets, and whole new and
  changed binary files to gitleaks. It masks text by byte, including files
  encoded outside UTF-8. The scanner uses pinned gitleaks 8.30.1 and its built-in rules.
  The Docker provider sources the executable from a digest-pinned OCI image
  and validates its SHA-256 before transfer. For an offline worker or the local
  provider, `gitleaksPath` points to a verified executable from that image
  (Linux amd64 or arm64) or the CI install script (macOS arm64 or Linux amd64).
  For local CLI gates, set `FACTORY_GITLEAKS_PATH` to that file. Raw findings
  remain inside the scanner sandbox. Only the path and line become findings
  evidence. A scanner error or an incomplete changed-file diff prevents a
  passing result.

The workspace returns capped stdout and stderr in `ExecResult` (64 KiB per
stream by default) and stores up to 1 MiB per stream in evidence. The workspace
drains excess output without retaining it and adds a truncation notice to
the evidence. The scanner suppresses raw gitleaks output before it reaches those streams.

## Verification

```sh
source ~/.nvm/nvm.sh && nvm use
bun run check
CI=true bun run test packages/verifier/test/docker.test.ts
CI=true bun test packages/verifier/test/docker.test.ts
docker ps -a --filter 'name=sf-p1-f2-' --format '{{.Names}}'   # the Docker test's prefix
docker ps -a --filter 'name=agentrail-verifier' --format '{{.Names}}'   # the product default (`namePrefix`)
```

The Docker test exercises the default image and builds a fixture image to run
Vitest, pytest, command, and gitleaks against local fixture repositories. It reports a skip when Docker is
unavailable locally and fails on a missing daemon when `CI=true`.
