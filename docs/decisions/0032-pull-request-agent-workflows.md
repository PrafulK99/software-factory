# ADR-0032: Pull requests as work for agent workflows, and checking out a pull request's head

- **Status:** proposed
- **Date:** 2026-12-23
- **Task:** issue #380 · **Author:** Claude Fable 5.2 (lead), with Sonnet builders and Opus reviewers
- **Plan sections:** docs/architecture-plan.md §3 (intake), §5.1 (components), §5.5 (verification service)

## Question

How does a pull request start an agent workflow, and how does an agent stage get the pull request's code, when that code may come from a fork whose author has no access to the repository?

## Options considered

**Intake source type**

| Option | For | Against |
| ------ | --- | ------- |
| Reuse `github.pull_request` with a non-verify workflow | The wording of the issue's acceptance criterion | The verifier takes the first matching `github.pull_request` source whatever workflow it names and then fails with "not a verify workflow"; the web projection, `factory gate run` and verify's repository list all key on that type. Four changes in code that must stay unchanged |
| **New types `github.pull_request_opened` and `github.pull_request_synchronized`** | The schema already accepts them; verify-only is untouched; an operator can react to first sight and to pushes separately | Two names to learn; a poller infers "opened" and "synchronized" from what it has seen, not from GitHub events |

**Carrying the head to the stage**

| Option | For | Against |
| ------ | --- | ------- |
| Put the head in the existing `baseRef`/`baseSha` | No contract change | The base commit is lost, so there is nothing to diff against; the prompt calls the head "base" |
| **Optional `AgentStageRequest.repo.head`** | Base and head both present; absent for every other request, so nothing else changes | A shared-contract field |
| Fetch a detached, history-free copy as review previews do | Smallest surface | No history and no diff, which a reviewer needs |

**Git proxy:** no change. It forwards fetches unfiltered and restricts only pushes, and GitHub serves a fork's head from the base repository at `refs/pull/<n>/head`.

## Evidence

- `packages/intake/test/pull-requests.test.ts`: opened and synchronized, drafts, the `factory/` guard, forks and a deleted fork, admission, duplicates, retries, restarts, cursor contents, and listings that fail part-way.
- `packages/agent-stage/test/executor.test.ts`, "a pull request head (#380)": a head not reachable from `main`, with `main` moved past the base, is checked out with the base present; a push is refused; the refusals in `plan()`.
- `packages/cli/test/up-github.test.ts` and `packages/workflow/test/pull-request-head.test.ts`: the resolver builds the head from params with no GitHub request and fails closed; a `workspace_write` stage is refused.
- `go/factory-net/internal/gitproxy/git_test.go`, `TestRealGitPullRequestHead`: real git fetches `refs/pull/1/head`, by commit and by ref, through a proxy session with no push refs.

Commands and results are in the pull request's Verification section.

## Decision

**GO WITH CONDITIONS.**

1. **Intake.** Two work sources. `opened` takes a pull request created after the source was enabled, the first time it passes the skips; `synchronized` takes a later head. Drafts are skipped unless `drafts: true`. A same-repository head under `factory/` is skipped, so the factory does not review its own pull requests in a loop. The dedupe key is `<host>/<repo>#<number>@<headSha>`: one run per head. A source's `admission.dedupe_key` replaces it, and a template without the head SHA then starts no run for a later head (`packages/intake/README.md`, "Dedupe key").
2. **Params.** `pr_number`, `base_ref`, `base_sha`, `head_ref`, `head_sha`, `is_fork`, `draft`. The target workflow must declare all seven. Only `pr_number` and the two SHAs are used to fetch anything; the refs are author-chosen text and are carried as data.
3. **Admission.** Unchanged rules, with the pull request's author as requester. The default role is `write`, so a fork's author is refused unless the operator lowers it.
4. **Checkout.** Only a `read_only` stage with no push ref may carry a head. The base commit is fetched, then the head, each verified by commit id; the working tree starts at the head.
5. **Untrusted tree.** With a head present the executor does not run the runner's `setup` commands or start a preview, and removes any `.factory-out` the head committed, so the pull request cannot run code before the agent's tool limits apply and cannot supply the stage's outputs.

## Consequences

- A pull-request stage has no installed dependencies and no build output. A reviewer reads and diffs; it does not run the project.
- A `workspace_write` stage in a pull-request run fails when it is reached, with `pull_request_head_read_only`. Fixing a pull request from the same run is a later design.
- A reopened pull request with an unchanged head, a base retarget and a base-branch move start no new run; a submitted run keeps the base it was given.
- Enabling an `opened` source does not start runs for pull requests that already exist.
- The review agent needs `Bash(git diff *)` and `Bash(git log *)` in its `tools.allow`; the read-only defaults cannot compare two commits.
- A pull request's stage goes only to a worker whose hello says `pullRequestHead` (or the coordinator's own worker). A worker from before this change would ignore the head and review the base, so it is passed over; with no capable worker the stage waits.
- A pull request's work item is built into a request only when the repository resolver pins the head its intake recorded and base (`head_sha`, `base_sha`); a resolver that returns no head, another head or another base fails the stage with `pull_request_invalid`, not retried.
- An intake event can be missing for an accepted run: when the work item was submitted, recording the `matched` event failed, and the pull request moved to a new head before the retry (or the retries ran out). The run exists and is not repeated; only the intake record of that delivery is lost. Issue intake gives up the same way.
- Architecture plan §3 and §5.1: pull requests are a work source as well as a verification input.

## Not verified

- No run against GitHub. That GitHub serves fork heads at `refs/pull/<n>/head` and by commit id from the base repository is relied on by the verifier and by review previews already, and is tested here only against local forges.
- No live agent run on a pull request, so how well an agent reviews with the prompt it is given is untested.
- Whether a harness loads instruction files (`CLAUDE.md`, `AGENTS.md`) from the checked-out tree. If one does, a pull request can address the agent directly, beyond the prompt injection any reviewer of untrusted code is exposed to.

## Open questions

- Admission checks the pull request's author, not who pushed a later head. On a fork pull request by an admitted author, anyone with push access to the fork can push code that is then submitted under that author's admission. The listing does not say who pushed. Should `synchronized` refuse forks by default?
- "Created after the source was enabled" uses the coordinator's clock. A pull request created within the clock's skew of that moment can be classed either way.
- Should intake refuse, at submit time, a workflow that has a `workspace_write` agent stage, instead of letting the run fail when it reaches it?
- `/factory` comment commands on a pull request do not reach a run these two sources started: among pull request sources, the match by external ID takes only the exact `github.pull_request` type (`packages/cli/src/up-intake-github.ts`). A run that opened the pull request and a `github.issue_comment` run for it are still found. Matching them too makes a verify-only run and a review run of the same pull request, or the runs of two heads, ambiguous, and an ambiguous comment is refused as `no_open_run`. Which run a comment should address needs its own decision.
