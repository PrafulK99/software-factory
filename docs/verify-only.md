# Verify-Only Mode: Offline Gates for Any Pull Request

Verify-only mode runs the factory's verification gates on a change that someone else wrote: a pull request opened by Claude Code, Codex, Copilot, Cursor or a person, or a local branch. The factory writes no code in this mode. It reads your gate definitions from `.factory/`, runs them, and reports the result as an exit code, a terminal summary, and (for pull requests) a GitHub check run called **Factory gates**.

There are four ways to run it:

| Where | Command | Needs GitHub credentials | Result goes to |
| --- | --- | --- | --- |
| Your machine, two git revisions | `factory gate run --base <rev> [--head <rev>]` | No | Terminal (or `--json`), exit code |
| Your machine, a GitHub pull request | `factory gate run --pr <n>` | Yes (`GITHUB_TOKEN` or a stored GitHub App) | Terminal, exit code, "Factory gates" check run, optional ledger file |
| GitHub Actions | The composite action in [`action/`](../action/README.md) | The workflow's `github.token` | "Factory gates" check run, job summary, ledger artifact, `exit-code` output |
| GitLab CI | The template in [`docs/examples/gitlab-ci/`](examples/gitlab-ci/.gitlab-ci.yml) (`--base` mode) | No | Job status, JSON report artifact |

`factory up --verify` also verifies pull requests continuously from a long-running process; see the [Solo Quickstart](quickstart.md).

## Set up a repository

Install the CLI (`curl -fsSL https://get.agentrail.co | sh`, `irm https://get.agentrail.co/install.ps1 | iex` on Windows, or `npm i -g agentrail-factory`; see [Install](../README.md#install)). To run from a source checkout instead, define the shell function the [README](../README.md#quickstart) shows.

```sh
cd /path/to/your-repo
factory init --verify-only     # writes .factory/ with a verify workflow and gates
factory baseline               # runs the command gates once on your current commit
```

The verify workflow is a `WorkflowTemplate` with exactly one stage, of kind `gate`. The reference is [`examples/workflows/verify.pull-request.yaml`](../examples/workflows/verify.pull-request.yaml): protected paths, diff limits, secret scan, tests, fail-to-pass, required checks, and an advisory LLM judge.

For pull-request mode, `.factory/factory.yaml` also needs an intake source that says which pull requests to verify:

```yaml
intake:
  sources:
    - id: verify_prs
      type: github.pull_request
      filter:
        labels: ["factory:verify"]
        authors: ["claude[bot]", "copilot-swe-agent[bot]"]
      admission: { ignore_bots: false }   # bots are ignored by default
      workflow: verify.pull-request
```

A `github.pull_request` source only ever feeds verify-only. To run an agent workflow on pull requests (a reviewer or a triage agent, with the pull request's head checked out read-only), use the `github.pull_request_opened` and `github.pull_request_synchronized` sources described in [`packages/intake/README.md`](../packages/intake/README.md); the two kinds of source can sit side by side in one `factory.yaml`.

A pull request matches on any listed label (case-insensitive) or any author glob. A source with neither list matches every pull request. The full matching rules are in [`packages/verify/README.md`](../packages/verify/README.md).

## Local mode: `factory gate run --base`

Commit the generated `.factory/` on the base branch before testing a change. The default Docker verifier uses its pinned Gitleaks image. For trusted local commands, [install the pinned scanner and export `FACTORY_GITLEAKS_PATH`](../README.md#option-b-run-gates-locally-on-your-own-repo-no-github-app-needed). The verifier rejects unrecognized executable checksums. `--isolation local` needs a POSIX host: on Windows, use the default Docker verifier or run inside WSL.

Local mode checks the diff between two commits of the repository you are in. It needs no GitHub App, no token and no pull request.

```sh
factory gate run --base main                         # main..HEAD, Docker verifier
factory gate run --base main --head feature/cache    # main..feature/cache
factory gate run --base main --isolation local       # no container: trusted code only
factory gate run --base main --workflow verify.pull-request --json
```

What it does (`runLocalGatePass` in [`packages/cli/src/gate.ts`](../packages/cli/src/gate.ts)):

1. Resolves `--base` and `--head` (default `HEAD`) to commits with `git rev-parse`. Only committed changes are verified.
2. Loads `.factory/` as it is at the `--base` commit, with the same loader as `factory validate`, the way `--pr` mode does. A change can't weaken the gates it is checked against: edits to `.factory/` in the head or the working tree take effect once they are on the base branch, and the run prints a note when `.factory/` differs between the two commits. A base commit with a missing or invalid `.factory/` stops the run with exit code 2.
3. Picks the workflow: `--workflow`, else the `workflow` of the first `github.pull_request` intake source, else `verify.pull-request`.
4. Runs every gate that does not need GitHub or a model: `builtin.protected_paths`, `builtin.diff_limits`, `builtin.dedupe`, `builtin.changed_files_match_intent`, `policy`, `command` (tests, lint, type-check), `builtin.fail_to_pass` and `builtin.secret_scan`.
5. Runs `llm_judge` gates when a judge is configured: set `FACTORY_JUDGE_PROXY_URL`, `FACTORY_JUDGE_PROXY_TOKEN` (a model-proxy run token, never a vendor key) and `FACTORY_JUDGE_CATALOG` (JSON: `[{"vendor":"openai","model":"gpt-6.2"}]`). Setting only some of them, or an invalid value, stops the run with exit code 2. The 10 most severe findings are printed under the gate; `--json` lists them all.
6. Lists `builtin.required_checks` and `external_check` gates, and `llm_judge` gates when no judge is configured, as `skipped` with the reason "requires a GitHub PR or judge model".

Local mode records nothing: there is no event store, no ledger entry and no check run.

Example terminal output (format from the source; values illustrative):

```text
factory gate run: 3f2a9c1..8be04d7 satisfied (verify.pull-request@1, docker)
  pass         protected_paths (hard_mandatory): No protected files touched
  pass         diff_limits (hard_mandatory): +111 −20 in 3 files
  pass         secret_scan (hard_mandatory)
  pass         tests (hard_mandatory)
  skipped      required_checks (hard_mandatory): requires a GitHub PR or judge model
  skipped      ai_review (advisory): requires a GitHub PR or judge model
```

With a judge configured, the last line becomes:

```text
  fail         ai_review (advisory): judge: fail (confidence 0.95, 1 finding)
    [high] src/cache.ts:42: The cache key leaves out the tenant, so one tenant can read another's data.
```

With `--json`, the same result is one JSON object: `{ ok, mode: "local", repo, workflow, isolation, baseSha, headSha, outcome, gates: [{ gate, kind, enforcement, result, summary }] }`. An `llm_judge` gate that ran also has `findings: [{ severity, message, path?, line? }]`.

## Pull-request mode: `factory gate run --pr`

```sh
factory gate run --pr 913 [--repo acme/web] [--ledger-out ledger.jsonl] [--state-dir .factory-local] \
  [--isolation docker|local] [--head <sha>] [--rerun] [--app <slug>] [--json]
```

- `--repo` defaults to the `origin` remote of the repository you are in.
- Credentials: `GITHUB_TOKEN`, else a GitHub App stored by `factory github-app create` (`--app` picks one when several are stored). The token is used by the host-side git fetch and the REST client. It never enters the verifier sandbox.
- `.factory/` is read at the pull request's **base** commit, never the head. A pull request that edits `.factory/` to remove a gate is still verified with the base's gates.
- The gates run in a Docker container with no network (`--network none`) and no git metadata, on a tar of the tracked tree.
- The result is published as the "Factory gates" check run on the head commit. If GitHub refuses (no `checks: write`, a fork's read-only token), the verification continues and prints a warning.
- `--ledger-out` writes the run's ledger entry as JSONL for `factory ledger import`. `--state-dir` records the run in the `factory up` event store.
- `--head <sha>` verifies only if the pull request's head is still that commit (`skipped: head_moved` otherwise).
- With `--state-dir`, a head that was already verified with the same configuration and metadata is not re-run (`already_verified`) unless you pass `--rerun`.

The full pipeline (ids, reopen periods, pass reuse, check-run conclusions, the evidence card) is documented step by step in [`packages/verify/README.md`](../packages/verify/README.md).

## Exit codes

The same codes apply to both modes and to the action's `exit-code` output (`GATE_EXIT` in [`packages/cli/src/gate-args.ts`](../packages/cli/src/gate-args.ts)):

| Code | Meaning |
| --- | --- |
| 0 | Every mandatory gate passed, or the pull request was skipped (no matching intake source, admission rejected, draft, closed, head moved) |
| 1 | A mandatory gate failed: the change is wrong |
| 2 | Usage: a bad command line, not a git repository, an unknown revision, no credentials, or (local mode) a missing or invalid `.factory/` or an unknown workflow |
| 3 | A gate kept erroring, a mandatory gate is inconclusive, or verification itself failed |

With `--state-dir`, a head that was already verified (`already_verified`) exits with its earlier outcome's code, so re-running does not turn a red result green. Without a state directory (the GitHub Action's case), each run starts with an empty in-memory store and verifies again.

## GitHub Action

The composite action in [`action/action.yml`](../action/action.yml) sets up Bun 1.4.5, installs the factory CLI from the software-factory checkout, optionally builds a verifier runner image, runs `factory gate run --pr <the triggering PR>`, exposes the exit code as `outputs.exit-code`, and uploads the ledger entry as the artifact `factory-ledger-<pr>-<run id>-<attempt>`.

The workflow to copy, its inputs, and how to reference the action from another repository are in [`action/README.md`](../action/README.md). The workflow uses `pull_request_target`, so the workflow file, the checkout and the action come from the base branch, and a pull request cannot edit the job that judges it. Do not add steps that check out or run the pull request's head, and do not use `isolation: local` with that trigger.

## GitLab CI

Copy [`docs/examples/gitlab-ci/.gitlab-ci.yml`](examples/gitlab-ci/.gitlab-ci.yml) into your project's `.gitlab-ci.yml`. On each merge request it installs a checksum-pinned release of the CLI and runs local mode, `factory gate run --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA" --head <head> --isolation docker --json`. It deletes any `factory-gate-report.json` and `factory-gate.log` left in the build directory first, then uploads both as artifacts, even when the gate fails.

- **Head commit.** The template uses `CI_MERGE_REQUEST_SOURCE_BRANCH_SHA`, falling back to `CI_COMMIT_SHA`. The gate compares the base and head trees directly, and in a merged-results pipeline `CI_COMMIT_SHA` is a merge commit that also contains the target branch's newer changes. The gates therefore check the merge request's own commits, not the merged result. `GIT_DEPTH: "0"` makes sure both commits are present.
- **Gates.** Gate documents (`kind: Gate` under `.factory/gates/`) and the verify workflow must be committed on the target branch. The job reads them from the merge base (`CI_MERGE_REQUEST_DIFF_BASE_SHA`), not the target branch tip, so a branch must be rebased to pick up newer gates. Local mode reads `.factory/` from the working tree, so the job replaces it with the merge base's copy before running, and it exits 2 if the merge base has none. Add `.gitlab-ci.yml` and `.factory/**` to your `protected_paths` gate.
- **Runner.** The template uses Docker-in-Docker, which needs a privileged runner. Self-managed runners need `privileged = true` and `"/certs/client"` in `volumes` under `[runners.docker]` in `config.toml`. The DinD daemon starts empty for each job, so your runner image (Python 3.12 or later, your toolchain, git) must be pulled from a registry or built in the job. The template's commented build step uses the base revision as the whole build context. Without Docker, pass `--isolation local` and remove everything Docker-specific: `services:`, the `DOCKER_TLS_CERTDIR` variable, the `unset DOCKER_…` line, the certificate wait, the `docker context` commands, the readiness loop, and `docker-cli` from the `apt-get install` line. Otherwise the job waits for certificates that never appear and exits 3. The job image then needs Python 3.12 or later, your toolchain, and gitleaks with `FACTORY_GITLEAKS_PATH`.
- **Docker context.** factory starts `docker` with only `PATH` and `HOME` in its environment, so `DOCKER_HOST`, `DOCKER_CERT_PATH`, `DOCKER_TLS_VERIFY`, `DOCKER_CONTEXT` and `DOCKER_CONFIG` never reach it. The template therefore does not set those variables (and unsets them in case the runner does). It waits up to 60 seconds for DinD to write `ca.pem`, `cert.pem` and `key.pem` into `/certs/client`, creates a docker context named `factory-dind` for `tcp://docker:2376` with those certificates, and makes it the current context. Both are stored in `$HOME/.docker`, which the CLI still finds. The readiness check then runs `docker info` with only `PATH` and `HOME` set, exactly as factory will, for up to 60 seconds. Keep `DOCKER_TLS_CERTDIR: /certs`: the DinD service reads it to generate the certificates.
- **Exit codes.** The [table above](#exit-codes) applies, and any non-zero code fails the job. The template's own checks exit 2 when the base has no `.factory/`, and 3 when the DinD certificates do not appear or the daemon does not answer through the context, each within 60 seconds.

**Protect the job itself.** Restoring `.factory/` from the base does not help if the merge request can edit `.gitlab-ci.yml`. GitLab runs the merge request's own copy of that file, so the request can delete the restore step or the whole job and still get a green pipeline. Protect the file in one of two ways:

- Point **Settings → CI/CD → General pipelines → CI/CD configuration file** at a file in a separate project that merge request authors cannot write to, for example `.gitlab-ci.yml@my-group/ci-config`.
- On GitLab Ultimate, enforce the job with a pipeline execution policy.

CODEOWNERS approval only controls whether an edited file can merge; it does not stop the edited pipeline from running and reporting success. For merge requests from forks, read the `.gitlab-ci.yml` diff before you run a pipeline in the parent project.

**Isolation risks.** A Docker socket mount or a privileged DinD service gives the job root access to the runner host, so use dedicated, ephemeral runners. `--isolation local` runs the merge request's code with the job's network, environment and `CI_JOB_TOKEN`. Use it only for trusted merge requests on throwaway runners, and keep secrets in protected variables.

## Verifier images

Execution gates (`command`, `fail_to_pass`) run inside your runner image, which must already contain your toolchain, your dependencies, git, and Python 3.12 or later (the sandbox's process wrapper needs it). Starter Dockerfiles with digest-pinned base images:

- Node/TypeScript: [`action/runner/Dockerfile.node`](../action/runner/Dockerfile.node)
- Python: [`action/runner/Dockerfile.python`](../action/runner/Dockerfile.python)
- Go: [`action/runner/Dockerfile.go`](../action/runner/Dockerfile.go)
- Rust: [`action/runner/Dockerfile.rust`](../action/runner/Dockerfile.rust)
- Java: [`action/runner/Dockerfile.java`](../action/runner/Dockerfile.java)
- Ruby: [`action/runner/Dockerfile.ruby`](../action/runner/Dockerfile.ruby)
- This repository's own CI image (Bun 1.4.5 and Node 24): [`action/runner/Dockerfile`](../action/runner/Dockerfile)

## In the web app

`factory up` shows verify-only runs with a `verify-only` badge. The Gates tab has the evidence card and one card per gate with its findings, cached and flaky flags, and evidence links. A satisfied run waits in `awaiting_approval`: the approval is a person merging the pull request on GitHub.

These screenshots are of the web app's demo fixtures (run `r_v913`), not a live repository:

![Gates tab of a verify-only run, light theme](ui/screens/verify-only-gates-light.png)

![Gates tab of a verify-only run, dark theme](ui/screens/verify-only-gates-dark.png)

![Artifact tab of a verify-only run](ui/screens/verify-only-artifact-light.png)

![Decision tab of a verify-only run](ui/screens/verify-only-decision-dark.png)

![Timeline tab of a verify-only run](ui/screens/verify-only-timeline-light.png)

## Related

- [Security Model](security-model.md): why the verifier is a separate offline sandbox.
- [Approvals](approvals.md): how agent runs (not verify-only runs) bind human approval to an exact artifact.
- [Moving from Symphony or custom loops](from-symphony.md): the quickest path to gates on an existing repository.
