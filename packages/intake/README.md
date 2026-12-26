# @agentrail/intake

The local PR poller watches open pull requests on one GitHub host. It passes the repository, PR number and observed head SHA to an injected `VerifyPullRequest`. The verifier matches sources, evaluates admission and runs gates.

`createPoller(options)` accepts a GitHub connection, repository slugs, a private cursor path, the verifier, an event source with `hasRun` and idempotent `append`, and an error reporter. The cursor file's parent directory must already exist. Use one poller per cursor. In `factory up`, the SQLite store's exclusive lock enforces this.

- Call `poll()` for one scan. The CLI scans immediately and then every 30 seconds. Each page has its own ETag and cached PR observations. A 304 reuses that page and still checks subsequent pages.
- Verification runs in the background. Two PRs can run concurrently by default. For a busy PR, only the newest pending observation is retained. A head, base ref, base SHA or observed PR metadata change queues verification. Infrastructure failures retain a diagnostic and retry with exponential backoff for up to three attempts per version.
- Rate limits pause requests across all configured repos on the connection. Waits are capped at one hour. The cursor retains reset deadlines, page observations, verification progress and retries across restarts. An interrupted verification is eligible for replay.
- A PR disappearing from a complete listing triggers a detail read for a known verify-only run. A confirmed merge or closure appends a catalog `change.resolved` event with the final head and artifact hash. The sink's receipt key covers retries across the append-to-cursor-write window.
- `rerun(runId, gates)` addresses an open PR through its shared verify run ID. An empty gate list reruns every gate. Accepted work runs in the background. A busy verifier returns a retryable refusal. `close()` cancels requests and waits for in-flight work before the caller closes the store.

## Issues and schedules (Milestone 1b)

`work` on `createPoller` (or `createWorkIntake` alone, with its own cursor file) adds intake that starts agent work through `Coordinator.submitWorkItem`, with every observation recorded through `Coordinator.recordIntake` (`intake.event_received`). It scans on each `poll()` beside the pull requests, on its own promise, so it never delays a PR verification; `close()` waits for it. Its progress lives in the same cursor file (`work`), and it shares the connection's rate-limit backoff.

Sources (`WorkSourceConfig`: factory.yaml's `intake.sources`, or a workflow's own sources with `workflow` set). Other types are skipped; an unknown filter field, or a `when`/`{{ }}` template without an injected `cel` evaluator, is a configuration error and `createPoller` throws.

| type | filter | matches |
|---|---|---|
| `github.issue_labeled` | `label` or `labels`, `repos` | an open issue with any listed label (case-insensitive) |
| `github.issue_assigned` | `assignee` (default: `botLogin`), `repos` | an open issue assigned to it |
| `github.issue` | both | either |
| `github.issue_opened` | `repos` | an issue opened after the source was first seen, asked for by its author |
| `github.pull_request_opened` | `repos`, `labels`, `authors`, `drafts` | a pull request intake evaluates for the first time |
| `github.pull_request_synchronized` | `repos`, `labels`, `authors`, `drafts` | a pull request evaluated before, with a new head SHA |
| `schedule.cron` | `cron`, `title`, `body`, `repo`, `params` | each due time (five-field cron, UTC; `@daily` and friends) |

- **Issues.** One walk of `GET /repos/{repo}/issues` per repository, sorted by update time: open issues the first time, then everything updated since the cursor, so a quiet repository costs one 304. Pull requests in the list are skipped. An observation is a new state of an issue (first seen, or its state, labels or assignees changed); each is recorded once.
- **Admission.** The requester is whoever applied the matching label or made the assignment (the issue events API), not the issue's author. A bot requester is ignored unless `ignore_bots: false`. Otherwise their role (`GET /repos/{repo}/collaborators/{user}/permission`, `role_name`, falling back to `permission`) must reach the lowest of `requester_roles` (default `[write]`; roles rank none < read < triage < write < maintain < admin). A login that now belongs to another account ID is always rejected. With `on_rejected: notify_requester`, the injected `notifyRejected` is called after the rejection is recorded.
- **Newly opened issues.** For `github.issue_opened` the requester is the issue's author. The source decides once per issue, when intake first sees it, and only for issues created after the source's own first scan of that repository (kept in the cursor, by GitHub's clock). The backlog starts nothing, and neither does an edit, a label or a reopening after that first look. Only this type may list the role `none`, in its own `admission`, which lets **anyone on GitHub** start a run: name a workflow whose stages are all `permissions: read_only`, and set `budgets`. Nothing checks that for you. Sources are tried in order, so list label sources first. An issue starts one run by default, so a label added after this source started one is a `duplicate`.
- **Outcomes and reasons.** `matched` (`label_matched`, `assigned_to_bot`, `issue_opened`, `schedule_due`), `ignored` (`label_missing`, `not_assigned`, `not_labeled_or_assigned`, `not_newly_opened`, `no_source_matched`, `when_false`, `issue_closed`, `requester_is_bot`, `missed_due_time`), `rejected` (`requester_not_admitted`, `requester_unknown`), `duplicate` (`already_submitted`, `dedupe_key_exists`).
- **Work items.** Title, body, requester, repository, labels, URL, `externalId` `owner/name#N`, a `deliveryId` per observation, and `dedupeKey` from `admission.dedupe_key` or `<host>/owner/name#N`. A second observation of a submitted issue is a `duplicate`; a closed issue starts nothing.
- **Requester identity.** With `requesterDirectory`, an admitted human issue actor with a stable GitHub account ID is recorded as the directory user it resolves to. An unbound actor keeps the GitHub login. The poll cursor saves the requester before submission so a retry uses the original principal after a rebinding.
- **Schedules.** A new schedule counts from when it is first seen. Each due time has its own `deliveryId` (`cron.<source>.<yyyymmddThhmmZ>`) and dedupe key, so a restart never fires one twice. After downtime only the latest missed due time fires; the skipped ones are recorded as one `missed_due_time`. Schedules need no GitHub requests and fire during a rate-limit wait.
- **Crashes and failures.** Delivery ids are deterministic and the cursor marks a delivery pending before submitting it, so a resubmission after a crash is recognized as this intake's own (`matched`, not `duplicate`). A failed observation retries with exponential backoff, three attempts, like a verification; a rate limit or shutdown doesn't count as an attempt.

Run the poller and CLI integration tests from the repository root.

```sh
source ~/.nvm/nvm.sh && nvm use
bunx vitest run packages/intake
bun test packages/intake
```

### Pull requests as work

A plain `github.pull_request` source stays verify-only. The two types above submit a pull request to an agent workflow instead, through `Coordinator.submitWorkItem`. The first matching source wins.

- **Opened and synchronized.** `opened` takes a pull request that was **created after the source was first seen** in that repository (kept in the cursor) and has not been decided yet; enabling the source does not submit the pull requests already open. A draft that becomes ready, or one that gains a required label, is still `opened`. `synchronized` takes a new head SHA of a pull request this intake has already looked at, whether or not a source took the earlier head, so a pull request that existed before the source, or that no `opened` source matched, is the baseline for later pushes.
- **One run per head.** The same head is decided once. A pull request that is closed and reopened with an unchanged head is not observed again: no event, no new run. A changed base branch or base SHA at an unchanged head starts no new run either, and a submitted run keeps the base it was given. A new head, even one pushed while the pull request was closed, is a new run. (The cursor keeps a closed pull request's entry for 30 days to know that; a reopen after that is a first sight.) If recording a submitted run fails and the base moves before the retry, a custom `admission.dedupe_key` that uses `base_sha` still keeps the key it first rendered for that head.
- **Params.** The target workflow must declare all seven params, each with a default of the matching type: `pr_number` (number), `base_ref`, `base_sha`, `head_ref`, `head_sha` (strings), `is_fork`, `draft` (booleans). The Coordinator rejects undeclared params or a type mismatch. `is_fork` is true when the head repository differs from the base (case-insensitive) or was deleted. A `when` expression sees `pull_request` (`number`, `title`, `url`, `labels`, `author`, `draft`, `base_ref`, `base_sha`, `head_ref`, `head_sha`, `is_fork`) beside `work` and `event`.
- **Skips**, each an `ignored` event: `pull_request_draft` (unless a source sets `drafts: true`), `factory_branch` (a same-repository head ref starting with `factory/`: the factory's own pull requests), and the usual `label_missing`, `author_not_listed`, `when_false`, `no_source_matched`.
- **Dedupe key.** `<host>/<repo>#<number>@<headSha>`, unless `admission.dedupe_key` says otherwise: one run per head.
- **Admission.** The requester is the pull request's author, under the same role and bot checks as issues (default `requester_roles: ["write"]`, bots ignored). A fork author without write access is `rejected` unless the source lowers `requester_roles`.
- **Cost and state.** The open pull requests come from the same paged, ETag-conditional list the verifier uses, so a repository both watch is listed once per poll. The cursor keeps one entry per open pull request, and one for 30 days after a complete listing no longer has it; a failed or partial listing prunes nothing. No cursor holds a pull request body: it is read once, just before submitting, and a head that moved since the listing is left to the next poll.
- **Trust.** Admission checks the pull request's **author**, not whoever pushed a later head. On a fork pull request by an admitted author, anyone with push access to that fork can push code that is then submitted under that author's admission. `head_ref` and `base_ref` are chosen by the author: treat them as data only, never as a command or path.

## Push sources (Phase 2)

`createPushIntake({ sources, sourceSecrets, admission, cel })` compiles the push sources and a snapshot of their signing credentials. Each source needs an explicit snake_case `id`. Load `sourceSecrets` from the coordinator's secret store at startup and rebuild the snapshot during rotation. Configuration fails whenever two sources use the same signing credential, including overlapping rotation keys. Vendor signatures authenticate the payload. Factory binds the verified delivery to the route through its credentials.

| Type | Provider filters |
|---|---|
| `sentry.issue_alert`, `sentry.issue_created` | `project` (as emitted by the provider, with numeric IDs expressed as strings) |
| `pagerduty.incident_triggered` | `service` (service ID) |
| `linear.issue_assigned` | `assignee` (required app user ID), `team` (team ID), `labels` (any of the listed label IDs) |
| `linear.agent_session_created` | `assignee`, `team`, `labels` |
| `slack.command`, `slack.app_mention` | `team`, `channel`, `command`, `transport` |

All sources accept `repo` to set the work item's target. Signed sources accept `maxAge` as a duration, such as `10m` or `24h`. Sentry uses `data.event.datetime` or `data.event.timestamp` for alerts and `data.issue.firstSeen` for issue creation, with a 24-hour default when those fields are present. PagerDuty uses `event.occurred_at`, also with a 24-hour default. Linear and Slack's signed delivery windows are 60 seconds and five minutes respectively. For a configured maximum age, they use the signed event time when supplied and the signed delivery time otherwise. Slack defaults to `socket_mode`. Set `transport: webhook` to accept HTTP signatures. `factory up` then returns Slack's URL verification challenge after the signature and timestamp pass. An HTTP slash command gets an empty 200 and no confirmation message in Slack.

Open `openPushAdmissionStore(path)` under the coordinator's private state directory while holding its exclusive writer lock. For webhooks and relay deliveries, call `processDelivery(delivery, now, directory, coordinator, store)` before returning the transport acknowledgement or the parser's reply. The standalone `verify(delivery, now)` checks both authenticity and freshness. `processDelivery` authenticates every retry and applies freshness only to deliveries awaiting their first decision. Its refusal result reports whether the signature passed. The coordinator logs signed refusals and counts unauthenticated refusals in memory, reporting them through local warnings.

For Slack Socket Mode, call `parse` with a connection-verified delivery containing the extracted JSON payload. Call `recordAndSubmit(observation, directory, coordinator, store)` for each observation before acknowledging. Both paths store the admission and its work request together before calling `recordIntake` and `submitWorkItem`. Call `resumePending(coordinator, store)` at startup to finish saved decisions even without a new delivery. A pending decision replays both idempotent operations. The store retains completed receipts so later retries keep the first decision.

`match` exposes the decision without writing it. It uses only the source named in the verified observation. The CEL binding `event` provides normalized provider fields, `type`, `source` and `externalId`. Dedupe templates are scoped to that source.

Sentry and PagerDuty requests act as their provider system principal. Slack and Linear resolve the triggering identity through the directory and require an active user with the requester role. The match result exposes `onRejected` so the transport can deliver connection guidance after recording the rejection.

## GitHub issue and PR comment commands

`github.issue_comment` accepts newly created issue comments and PR conversation comments. Configure a source ID and workflow. The optional `filter.repo` restricts which repository can submit, `filter.labels` matches any listed label, and `filter.maxAge` defaults to 24 hours from the signed comment creation time. A comment more than five minutes ahead of the coordinator clock is also refused.

Commands start with `/factory` on the leading line. Use `createGitHubCommentAdapter({ prefix, botLogin })` as a per-source adapter in `createPushIntake` to replace the prefix or accept a bot mention as well. `run` and `start` submit work linked to the issue or PR. They use the command instructions, or the subject description when instructions are omitted. `guide` and `interrupt` accept up to 4,000 characters of guidance. They target the open run, as do `retry` and `cancel`. Ordinary comments are recorded as `not_a_command` and unknown commands as `unknown_command`.

Pass the directory's `mode`, `resolve`, `user` and `roles` to intake. Team mode requires an active requester with a binding to the numeric GitHub user ID. Repository admission uses `admission.requester_roles` and `ignore_bots`. Set `githubCommentPermission` on `createPushIntake`. The exported helper of the same name uses the GitHub repository role endpoint and checks the returned account ID.

Use `processDelivery` for webhooks and `processPolledGitHubComment` as the receiver for `createGitHubCommentPoller`. Give the poller the same prefix and mention configuration, the source ID and maximum age, and a private cursor path per repository and source. It walks GitHub's repository conversation comments in creation order and saves page ETags and the next page after successful processing. The REST API exposes the current comment revision. Polling records comments already edited when first fetched as `comment_edited`.

For run actions, supply the two `GitHubCommentCoordinator` callbacks alongside `recordIntake` and `submitWorkItem`. Intake persists the selected run ID, actor, identity proof, action and delivery ID before dispatch or acknowledgement. Pass that delivery ID as the coordinator's idempotency key and re-check the identity and run permissions in the action transaction. Startup replay uses the same persisted target. Poll and webhook deliveries for the same source share admission by GitHub comment ID.
