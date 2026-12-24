# Phase 4 exit evidence

> **Historical checkpoint.** This document records the Phase 4 engineering gate snapshot at revision `2d1c5fb346c3fb3c4a1abc60c5214aa334d535f3`. Non-code domain packs and earned autonomy remain opt-in and experimental until live pilot qualification completes.

**Engineering decision at snapshot — hold.** The five domain packs ran on SQLite with recorded adapters. All six packs installed and compiled together. The installed `meta.improve` workflow blocked before mining, even with its evaluator registered. The isolated CLI startup blocker (item #2 below) has since been closed on `main`. The release and operator reviews (P4-R3 and P4-R3C) remain tracked for Phase 4 GA.

**Production pilot decision — open.** These runs used local fixtures. They establish no live benchmark result, delivered page, cloud mutation or partner promotion. The release criteria and owner decisions are in [the Phase 4 plan, §§5–6](plan.md) and [ADR-0026](../decisions/0026-phase-4-domains-and-autonomy.md).

## Engineering evidence

The [suite](../../packages/cli/test/phase4-e2e/) runs `factory pack add` for each of the six local packs and checks their pins with `pack list` and `pack verify`. The temporary workspace provisions the two agent files shipped with Perf as its setup guide specifies. The CLI validates each staged tree, and the workflow compiler resolves the final installation using the normal agent loader, including both development handoff templates. The domain tests submit work through the HTTP intake or a signed fixture webhook, call the normal approval API and drain the workflow scheduler. The tests supply stage outputs, provider responses and clocks. The coordinator, approval policies, gate runner, domain evaluators and SQLite event store execute locally.

| Area | Observation |
| --- | --- |
| PM | The EARS and issue-set gates accepted two linked requirements. Product and engineering approved the issue set. The tracker accepted the first issue and lost its reply. After SQLite reopened, reconciliation found that issue, created the second and recorded one success receipt linking both requirements to their tracker and dev run IDs. The recorded dispatcher captured the typed bindings and prerequisite run ID. Production enforcement of the dependency hold still needs an integrated dispatcher. [PM test](../../packages/cli/test/phase4-e2e/pm.test.ts) |
| SRE | A signed PagerDuty fixture started a read-only investigation. The typed artifact runner checked citations, a human authorized the dry-run hash, and the non-git observer checked SLO recovery. The secret scan ran before a source-authorized reviewer approved the derivative. The spawned dev run retained its restricted input and parent link. An admin could see the incident in work items, inbox, ledger and event stream. An approver could see a public stream watermark but could neither see the incident title nor resolve its opaque notification. The miner excluded the restricted ledger row. Three restricted-child publication attempts received `publication_refused` with zero submissions to Bitbucket, Linear or GitHub. [Incident test](../../packages/cli/test/phase4-e2e/sre.test.ts) · [publication test](../../packages/cli/test/phase4-e2e/publication.test.ts) |
| DevOps | A saved plan containing a provisioner failed the OPA floor. A second IAM plan passed with bound binary and derived JSON digests. Two platform voters and one security voter approved it. A closed calendar withheld the grant. After reopening SQLite and advancing the clock into the window, the broker minted one 60-second grant and the runner executed exactly `terraform apply saved.tfplan`. [DevOps test](../../packages/cli/test/phase4-e2e/devops.test.ts) |
| Perf | The reviewer approved the yardstick, A/A passed and a six-way fanout searched within the six-iteration cap. The selected hash received one fresh confirmation on the sealed holdout version. The confirming pass made zero cache accesses, and a second claim on the version failed. The evidence card referenced the published fixture PR and the 50 raw paired timings, RSS and suite-time guards. The bench manifest was signed for a recorded host. [Perf test](../../packages/cli/test/phase4-e2e/perf.test.ts) |
| Design | The workflow checked recorded visual, axe and token evidence against pinned Figma, Storybook, renderer and baseline revisions. Moving the visual baseline or Figma revision after designer approval invalidated that approval and produced zero publications. The unchanged revision published once. [Design test](../../packages/cli/test/phase4-e2e/design.test.ts) |
| Meta | The compiler refused an autonomy block on the installed template. The executable adapter suite mined eligible findings, excluded restricted ancestry, exercised all three allowed proposal kinds and rejected policy loosening. Sealed replay and fresh confirmation bound the proposal to its evaluation. The merge effector rejected proposer, earned-auto and stale-review attempts. Independent factory CODEOWNERS approval activated the candidate for new runs. A monitored regression produced a revert proposal requiring human review. The installed scheduler run stopped at `mine` as described below. [Installation test](../../packages/cli/test/phase4-e2e/install.test.ts) · [meta tests](../../packages/cli/test/phase4-e2e/meta.test.ts) · [adapter assertions](../../packages/evals/src/meta/test/acceptance.ts) |
| Judge and operators | The recorded judge suite reproduced confusion counts and ratios, including abstentions and undefined denominators, joined independent labels and distinguished routine samples from disagreements. Web and CLI tests exercised scoped evidence, replay exclusions, calibration, audit decisions, stale authority, restricted refs and switch receipts. The operator SDK also read the live fixture's post-switch generation and audit inbox. The web production build completed. [Judge](../../packages/judge/test/phase4-calibration.test.ts) · [web](../../apps/web/test/phase4-operator.test.ts) · [CLI](../../packages/cli/test/phase4-commands.test.ts) |

## Witnessed in-flight switch and recovery

In the [switch drill](../../packages/cli/test/phase4-e2e/autonomy.test.ts), the operator enabled shadow mode, recorded one independent human decision matching its prediction, and promoted the fixture scope. The fixture uses a one-run qualification floor and an audit sampling rate of 1. A first auto-approved effect populated the audit inbox. The drill interrupted a second auto-approved effect at the broker's submission boundary.

| Witness | Recorded result |
| --- | --- |
| Interrupted run | `r_b59542b1778bac7f766c7a289e8629fe`, workflow `earned.e2e`, effect `github.merge_pull_request` |
| Operator command | `POST /api/v0/operator/switch` with expected generation 0. The HTTP receipt confirmed generation 1 and enabled status. Its event ID `coord-1:116` identified the journaled `autonomy.switch_changed`. |
| Broker and fallback | Exactly one `effect.fenced`, zero downstream mutations on the interrupted run, exactly one reopened human request linked to the automatic approval. Both the change and triage hashes matched the originals. The change was `sha256:f43168fa26ae4dc0bcd76ee9dbe406cc86c167a79dd642016bdd48dc2da757cb`. |
| Human completion | The reviewer submitted the original bindings to the actions API. The run succeeded with one downstream submission. The switch stayed active at generation 1 and the scope was in human approval mode. |
| Journal replay | Folding the final SQLite journal from scratch reproduced the persisted projections, including approval bindings, effect records and receipts, earned scope and the audit queue containing the earlier sampled run `r_774a9ee3732e1f838850f26e94fcbf33`. |

A separate process exited after the recorded provider durably accepted an effect and before the coordinator acknowledged it. A new coordinator opened the same SQLite and blob stores, saw the effect still started, retried the original key and hash, and recovered the original receipt. Two attempts produced one provider acceptance and one journaled success. The DevOps window test covers the other restart boundary. [Crash recovery test](../../packages/cli/test/phase4-e2e/recovery.test.ts)

## Verification

Run from the repository root with Node 24.22.3 and Bun 1.4.5.

```sh
source ~/.nvm/nvm.sh && nvm use && bun install --frozen-lockfile
bun run format && bun run lint && bun run workspace-imports:check && bun run typecheck
npx vitest run packages/cli/test/phase4-e2e
bun test packages/cli/test/phase4-e2e
npx vitest run packages/judge/test/phase4-calibration.test.ts apps/web/test/phase4-operator.test.ts packages/cli/test/phase4-commands.test.ts
bun test packages/judge/test/phase4-calibration.test.ts apps/web/test/phase4-operator.test.ts packages/cli/test/phase4-commands.test.ts
bun run web:build --outDir "$(mktemp -d /tmp/sf-p416-web-XXXXXX)"
VITEST_MAX_WORKERS=8 DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check
DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run test:bun
```

| Check | Result |
| --- | --- |
| Frozen install, format, lint, workspace imports, typecheck | Passed. Biome reported 256 warnings and 417 informational diagnostics. |
| P4-16 | Node 11/11 and Bun 11/11 across 10 files. Bun reported 141 expectations. This total includes the installed meta admission test that reproduces the blocker. |
| Judge, operator web and CLI | Node 22/22 and Bun 22/22. Web build passed with a bundle-size warning. |
| Repository check, Docker hidden | Node reported 6,225 passed, 177 skipped and 1 failed across 651 files. The sole failure was the isolated CLI startup described below. The check stopped at the Node stage. |
| Full Bun run, Docker hidden | 6,231 passed, 182 skipped and 1 failed across 651 files. The same isolated CLI startup was the sole failure. |

## Release blockers and ownership

1. **Workflow engine and integration lead — CLOSED on integrated head.** A `gate` stage with no input now runs when it declares `outputs` (never with an `llm_judge` gate), over a stand-in subject derived from its stage instance. Its gates' labelled report evidence is kept in the `gateEvidence` global projection, and a cleared pass publishes each declared output from it, including `eval_report`, or blocks with `gate_error` when one is missing or invalid. The installed `meta.improve` run in the [meta tests](../../packages/cli/test/phase4-e2e/meta.test.ts) goes from mining through proposal, sealed replay, CODEOWNERS approval, merge, a failed rollout check and an open revert pull request, with recorded evaluators and a scripted forge. Wiring the meta evaluators into the pack's composition remains open. [Installed template](../../packs/meta/workflows/meta.improve.yaml) · [gate admission](../../packages/workflow/src/decide/stages.ts) · [output publishing](../../packages/workflow/src/decide/gates.ts)
2. **Verifier and CLI packaging owners — CLOSED on integrated head.** Embedded the three PM JSON schemas inside `packages/verifier/src/pm/schemas.ts` and `packages/effectors/src/pm/dev-input-schema.ts` instead of cross-root `../../../../packs/pm/` imports; `apps/hosted/test/phase5-foundations.test.ts` (`boots the solo CLI on a fresh SQLite store in an installation without enterprise adapters`) now passes on both Node 24 and Bun 1.4.5.
3. **Composition and pack owners.** The test composition injects domain evaluators and scoped artifact readers, recorded bench placement, on-call identity, IAM facts, handoff grants, notification resolution, effectors and broker authority. The installed PM workflow produces a durable issue-to-child trace, but the dispatcher used here submits dev intake and records the typed plan at its adapter boundary. Verify dependency holds and scoped reads in the production dispatcher. Exercise the configured pack wiring, restricted git pushes, escalation outbox and switch fence through a deployed `factory up` before enabling effects. `factory up --agents` now has the registrar for this wiring ([up-domains.ts](../../packages/cli/src/up-domains.ts), #384 slice 2). It builds the domain gates and effectors from ports supplied through `AgentsRuntime.domains`, in GitHub, `--forge` and `--local` modes. Every complete port is registered, even one no current workflow uses, because a pinned run may still need it after a restart. It also finds the domain gates and effectors that the compiled workflows use. What is missing decides what happens, whatever the pack. A workflow whose domain effector (`devops`, `sre`, `pm`, `design`) has no port refuses startup, naming the pack, workflow, stage and port, as compile did before. A domain gate without its port gets a warning instead, and the workflow starts, as before. The warning says what the gate's enforcement makes a run do: a `hard_mandatory` or `soft_mandatory` gate blocks the run with `gate_error` (a person can waive a soft one), or with `policy_denied` when a fanout's branch gate disqualifies every branch. An `advisory` or `shadow` gate's error is recorded and the run goes on. On a gate stage that publishes outputs, the run blocks with `gate_error` only if no other passing gate reports them. Effect stage preconditions, such as devops' `base_unchanged_since_plan` on `apply`, are never evaluated by the engine, with or without the port, so the effect runs without that check; `factory up` warns about each one. Evaluating them is still open. Still open: the packaged CLI ships no production ports. The missing pieces are the Terraform and runbook brokers, the PM tracker, Figma and Storybook publishing, the bench provider, and meta's ledger lineage, `no_loosening` and holdout custody. The perf evaluator also needs a plan per pass. `slack.*` webhook intake and `jira.*` intake (which needs an `integrations` schema change) are not wired, and `factory up --verify` does not register domain gates. [Integration handoffs](plan.md#integration-notes-lead)
4. **Release and operator reviewers.** Close P4-R3 and P4-R3C on one integrated revision, including a serial check with the required Docker services. The prior Wave 2 GO decisions cover their own scope. [Task board](plan.md#5-milestones--phase-4-exit-criteria)

## Production pilot evidence still required

| Owner observation | Evidence required to close |
| --- | --- |
| Benchmark operator | Attest the chosen physical bench host, CPU settings, exclusive lease, signed manifest and independently held confirm inputs. |
| Incident and infrastructure operators | Witness a real escalation delivered to the eligible on-call recipient and a role-checked resolution. Exercise brokered submission, fencing and reconciliation in an authorized disposable cloud or Kubernetes environment. |
| Participating teams | Supply consented, redacted evidence of the same non-code workflow operating at three or more teams. |
| Design partner and audit owner | Qualify one task class for auto under a pinned policy. Preserve the cohort, decision and applied hashes, sampled human review, and receipts from a witnessed live in-flight switch drill. |

Owners still need to choose the teams, first eligible action, audit owners, benchmark host and holdout custodian. Pin promotion thresholds, audit rate, backlog limits, replay coverage and tolerances before collecting partner evidence. Keep the production pilot open until all observations are recorded.
