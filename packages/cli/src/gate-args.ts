/** Command-line options of `factory gate run`. */

export interface GateRunArgs {
  pr: number;
  /** Local git mode: verify the diff from `base` to `headRef` (default HEAD) without a GitHub PR. */
  base: string | undefined;
  /** Local git head revision (used with `base`; defaults to HEAD). */
  headRef: string | undefined;
  /** Optional workflow name override for local `--base` runs. */
  workflow: string | undefined;
  /** "owner/name"; undefined means "from the git remote". */
  repo: string | undefined;
  /** Verify only if the head is still this commit (PR mode). */
  headSha: string | undefined;
  ledgerOut: string | undefined;
  stateDir: string | undefined;
  isolation: "docker" | "local";
  /** Verify a head that was already verified, ignoring cached gate results. */
  rerun: boolean;
  /** The stored GitHub App to use when GITHUB_TOKEN is unset. */
  app: string | undefined;
  json: boolean;
}

export type GateParsed = { ok: true; args: GateRunArgs } | { ok: false; message: string } | "help";

/** Exit codes of `factory gate run`. */
export const GATE_EXIT = {
  /** Every mandatory gate passed (or the PR was skipped: not matched, a draft, closed, moved). */
  satisfied: 0,
  /** A mandatory gate failed: the change is wrong. */
  failed: 1,
  /** The command line or the credentials are wrong. */
  usage: 2,
  /** A gate kept erroring, needs a person (inconclusive), or verification itself broke. */
  error: 3,
} as const;

export function parseGateArgs(argv: readonly string[]): GateParsed {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === "-h" || sub === "--help" || sub === "help") return "help";
  if (sub !== "run") return { ok: false, message: `unknown gate command: ${sub} (try: gate run)` };
  const args: GateRunArgs = {
    pr: 0,
    base: undefined,
    headRef: undefined,
    workflow: undefined,
    repo: undefined,
    headSha: undefined,
    ledgerOut: undefined,
    stateDir: undefined,
    isolation: "docker",
    rerun: false,
    app: undefined,
    json: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : rest[++i]);
    const noValue = (name: string) =>
      inline !== undefined ? { ok: false as const, message: `${name} takes no value` } : undefined;
    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "--pr": {
        const v = value();
        if (v === undefined || !/^[1-9]\d{0,9}$/.test(v))
          return { ok: false, message: "--pr needs a pull request number" };
        args.pr = Number(v);
        break;
      }
      case "--repo": {
        const v = value();
        if (!v || !/^[\w.-]+\/[\w.-]+$/.test(v))
          return { ok: false, message: "--repo needs owner/name" };
        args.repo = v;
        break;
      }
      case "--base": {
        const v = value();
        if (!v || v.startsWith("--")) return { ok: false, message: "--base needs a git revision" };
        args.base = v;
        break;
      }
      case "--workflow": {
        const v = value();
        if (!v || v.startsWith("--"))
          return { ok: false, message: "--workflow needs a workflow name" };
        args.workflow = v;
        break;
      }
      case "--head": {
        const v = value();
        if (!v || v.startsWith("--"))
          return { ok: false, message: "--head needs a commit id or git revision" };
        args.headRef = v;
        if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)) args.headSha = v;
        break;
      }
      case "--ledger-out": {
        const v = value();
        if (!v) return { ok: false, message: "--ledger-out needs a file" };
        args.ledgerOut = v;
        break;
      }
      case "--state-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--state-dir needs a directory" };
        args.stateDir = v;
        break;
      }
      case "--isolation": {
        const v = value();
        if (v !== "docker" && v !== "local")
          return { ok: false, message: "--isolation needs docker or local" };
        args.isolation = v;
        break;
      }
      case "--app": {
        const v = value();
        if (!v) return { ok: false, message: "--app needs the stored GitHub App's slug" };
        args.app = v;
        break;
      }
      case "--rerun": {
        const bad = noValue("--rerun");
        if (bad) return bad;
        args.rerun = true;
        break;
      }
      case "--json": {
        const bad = noValue("--json");
        if (bad) return bad;
        args.json = true;
        break;
      }
      default:
        return {
          ok: false,
          message: a.startsWith("-") ? `unknown option: ${a}` : `unexpected argument: ${a}`,
        };
    }
  }
  if (args.pr !== 0 && args.base !== undefined)
    return { ok: false, message: "--pr and --base are mutually exclusive" };
  if (args.pr === 0 && args.base === undefined)
    return { ok: false, message: "gate run needs --pr <number> or --base <rev>" };
  if (args.pr !== 0 && args.headRef !== undefined && args.headSha === undefined)
    return { ok: false, message: "--head needs a full commit id" };
  // Reject options the selected mode silently ignores: a local run writes no
  // ledger, keeps no state, and never re-reads a cached verdict or a stored
  // GitHub App; a PR run never reads a local workflow override.
  if (args.base !== undefined) {
    if (args.ledgerOut !== undefined)
      return {
        ok: false,
        message: "--ledger-out requires --pr mode (a local --base run writes no ledger entry)",
      };
    if (args.stateDir !== undefined)
      return {
        ok: false,
        message: "--state-dir requires --pr mode (a local --base run keeps no event store state)",
      };
    if (args.rerun)
      return {
        ok: false,
        message: "--rerun requires --pr mode (a local --base run has no cached verdict to ignore)",
      };
    if (args.app !== undefined)
      return {
        ok: false,
        message: "--app requires --pr mode (a local --base run needs no stored GitHub App)",
      };
  }
  if (args.pr !== 0 && args.workflow !== undefined)
    return {
      ok: false,
      message: "--workflow requires --base mode (a --pr run reads the workflow at the PR base)",
    };
  return { ok: true, args };
}

export const GATE_USAGE_LINE =
  "factory gate run (--pr <n> [--head <sha>] [--ledger-out <file.jsonl>] [--state-dir <dir>] [--rerun] [--app <slug>]\n                   | --base <rev> [--head <rev>] [--workflow <name>])\n                   [--repo owner/name] [--isolation docker|local] [--json]";

export const GATE_USAGE = `gate run  Verify a pull request (--pr) or a local git diff (--base).
          In --pr mode: reads .factory/ at the PR's base revision, runs the matched workflow's
          gates in a verifier sandbox, and publishes the evidence card as a GitHub check run.
          In --base mode: reads .factory/ at the base commit (not the working tree or the head,
          so a change cannot weaken its own gates), then runs all local deterministic and command
          gates (protected_paths, diff_limits, secret_scan, tests, lint, typecheck, fail_to_pass)
          on base..head without needing a GitHub App or pull request. Commit .factory/ on the
          base branch first; only committed changes are checked.
          In either mode, llm_judge gates run when FACTORY_JUDGE_PROXY_URL,
          FACTORY_JUDGE_PROXY_TOKEN and FACTORY_JUDGE_CATALOG are set.
          In either mode, configured Agentrail simulations use AGENTRAIL_API_KEY and workspace
          quota to check the deployed product.

gate run options (options are rejected, not ignored, when used in the wrong mode):
  --pr <n>              The pull request number (GitHub mode).
  --base <rev>          Base git revision for local verification (no GitHub credentials needed).
  --head <rev>          PR mode: verify only if the PR's head matches this full commit id.
                        Local --base mode: head git revision to verify (default: HEAD).
  --repo owner/name     Default: the origin remote of the repository you are in.
  --isolation <kind>    docker (default) or local. local runs gate commands on this machine
                        with no isolation: only for trusted code or a throwaway CI machine.
                        Not available on Windows.
    Set FACTORY_GITLEAKS_PATH to the pinned gitleaks executable for local secret scans.
  --json                Print the result as JSON.

  PR (--pr) mode only:
    --ledger-out <file>   Write the run's ledger entry as JSONL (for \`factory ledger import\`).
    --state-dir <dir>     Record the run in this event store (the \`factory up\` state directory).
                          Default: an in-memory store, gone when the command ends.
    --rerun               Verify a head that was already verified, ignoring cached results.
    --app <slug>          Which stored GitHub App to use when several are stored.

  Local (--base) mode only:
    --workflow <name>     Workflow name, read at the base commit (default: verify.pull-request).

gate run exit codes: 0 satisfied, or skipped (not matched, draft, closed, head moved);
1 a mandatory gate failed; 2 usage or credentials; 3 a gate error, an inconclusive gate,
or verification itself failed. An already verified head exits with its earlier outcome's code.
`;

export type GateResolveArgs = {
  repo: string;
  pr: number;
  outcome: "merged" | "closed";
  headSha?: string;
  store?: string;
  ledgerOut?: string;
};

export function parseGateResolveArgs(
  argv: readonly string[],
): { ok: true; args: GateResolveArgs } | { ok: false; message: string } | "help" {
  const args: Partial<GateResolveArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] as string;
    if (word === "--help" || word === "-h") return "help";
    const [flag, inline] = word.split(/=(.*)/s);
    const value = () => inline ?? argv[++i];
    switch (flag) {
      case "--repo": {
        const repo = value();
        if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo))
          return { ok: false, message: "--repo needs owner/name" };
        args.repo = repo;
        break;
      }
      case "--pr": {
        const pr = value();
        if (!pr || !/^[1-9]\d{0,9}$/.test(pr))
          return { ok: false, message: "--pr needs a pull request number" };
        args.pr = Number(pr);
        break;
      }
      case "--outcome": {
        const outcome = value();
        if (outcome !== "merged" && outcome !== "closed")
          return { ok: false, message: "--outcome needs merged or closed" };
        args.outcome = outcome;
        break;
      }
      case "--head": {
        const head = value();
        if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
          return { ok: false, message: "--head needs a full commit id" };
        args.headSha = head;
        break;
      }
      case "--store":
      case "--ledger-out": {
        const path = value();
        if (!path || path.startsWith("--")) return { ok: false, message: `${flag} needs a file` };
        if (flag === "--store") args.store = path;
        else args.ledgerOut = path;
        break;
      }
      default:
        return { ok: false, message: `unknown gate resolve option: ${word}` };
    }
  }
  const { repo, pr, outcome, store, ledgerOut } = args;
  if (!repo || !pr || !outcome)
    return { ok: false, message: "gate resolve needs --repo, --pr and --outcome" };
  if (store && ledgerOut)
    return { ok: false, message: "--store and --ledger-out are mutually exclusive" };
  return { ok: true, args: { ...args, repo, pr, outcome } };
}

export const GATE_RESOLVE_USAGE_LINE =
  "factory gate resolve --repo <owner/name> --pr <n> --outcome <merged|closed>\n                       [--head <sha>] [--store <file.sqlite> | --ledger-out <file.jsonl>]";

export const GATE_RESOLVE_USAGE = `gate resolve  Record an observed PR merge or closure without running gates.
  --store <file>       Update an existing SQLite event log (default: the local factory store).
  --ledger-out <file>  Finalize an existing JSONL export from gate run in place.
  --head <sha>         The observed head for the event log. Defaults to the latest recorded head.
`;
