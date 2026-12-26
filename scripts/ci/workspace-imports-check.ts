import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type Node, SyntaxKind } from "typescript/unstable/ast";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
} from "typescript/unstable/ast/is";
import { visitEachChild } from "typescript/unstable/ast/visitor";
import { API } from "typescript/unstable/async";

type Manifest = {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

// Existing test-only imports use exact importer and target paths so new consumers still fail CI.
const allowedTestImports = new Set([
  // Shared fixtures have no public testing export.
  "packages/agent-stage/test/executor.test.ts:packages/workflow/test/fixture.ts",
  "packages/agent-stage/test/exit-credentials-resume.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/agent-stage/test/exit-credentials.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/agent-stage/test/exit-credentials.test.ts:packages/server/test/team-app.ts",
  "packages/cli/test/exit-credentials-canary.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/cli/test/exit-credentials-gateway.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/cli/test/exit-credentials-gateway.test.ts:packages/redteam/test/world.ts",
  "packages/cli/test/exit-credentials-keychain.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/cli/test/exit-credentials-people.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/cli/test/exit-credentials-people.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/exit-credentials.test.ts:packages/linear/test/fixtures/linear.ts",
  "packages/cli/test/exit-credentials.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/cli/test/exit-credentials.test.ts:packages/slack/test/fake-slack.ts",
  "packages/cli/test/exit-credentials.test.ts:packages/slack/test/fixtures.ts",
  "packages/cli/test/exit-recovery-notifications.test.ts:packages/slack/test/fake-slack.ts",
  "packages/cli/test/exit-recovery-notifications.test.ts:packages/slack/test/fixtures.ts",
  "packages/cli/test/exit-recovery/linear.ts:packages/linear/test/fixtures/linear.ts",
  "packages/cli/test/exit-recovery/notifications.ts:packages/slack/test/fixtures.ts",
  "packages/cli/test/findings.test.ts:packages/core/test/stores.ts",
  "packages/cli/test/gate.test.ts:packages/verify/test/support.ts",
  "packages/cli/test/replay.test.ts:packages/core/test/stores.ts",
  "packages/cli/test/replay.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/review/p1-r1a.test.ts:packages/judge/test/helpers.ts",
  "packages/cli/test/review/p1-r2a-replay.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/review/p1-r2a-reviews.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/serve-workers-wave3.test.ts:packages/slack/test/fake-slack.ts",
  "packages/cli/test/serve-workers-wave3.test.ts:packages/slack/test/fixtures.ts",
  "packages/cli/test/serve-workers/git-rpc.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/serve-workers/mcp-coordinator-proc.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/serve-workers/support.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/team-policy.test.ts:packages/server/test/team-app.ts",
  "packages/cli/test/up-agents.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/up-agents.test.ts:packages/agent-stage/test/support.ts",
  "packages/cli/test/up-context-prompt.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/up-docker-gateway.test.ts:packages/agent-stage/test/support.ts",
  "packages/cli/test/up-factory-mcp-hold.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/up-factory-mcp-hold.test.ts:packages/agent-stage/test/support.ts",
  "packages/cli/test/up-factory-mcp-hold.test.ts:packages/slack/test/fake-slack.ts",
  "packages/cli/test/up-factory-mcp-hold.test.ts:packages/sync/test/support.ts",
  "packages/cli/test/up-factory-mcp-restart.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/up-factory-mcp-restart.test.ts:packages/slack/test/fake-slack.ts",
  "packages/cli/test/up-factory-mcp-restart.test.ts:packages/sync/test/support.ts",
  "packages/cli/test/up-fanout.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/up-fanout.test.ts:packages/agent-stage/test/support.ts",
  "packages/cli/test/up-fanout.test.ts:packages/sync/test/support.ts",
  "packages/cli/test/up-findings.test.ts:packages/ledger/test/findings-ledgers.ts",
  "packages/cli/test/up-intake.test.ts:packages/intake/test/fixtures/pagerduty.ts",
  "packages/cli/test/up-intake.test.ts:packages/intake/test/fixtures/sentry.ts",
  "packages/cli/test/up-intake.test.ts:packages/intake/test/fixtures/slack.ts",
  "packages/cli/test/up-intake.test.ts:packages/linear/test/fixtures/linear.ts",
  "packages/cli/test/up-intake.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/up-lifecycle.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/up-mcp-f47.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/up-model-proxy-pin.test.ts:packages/workflow/test/dispatch-harness.ts",
  "packages/cli/test/up-people-outbox.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/up-people.test.ts:packages/notify/test/push-fixture.ts",
  "packages/cli/test/up-people.test.ts:packages/slack/test/fake-slack.ts",
  "packages/cli/test/up-people.test.ts:packages/slack/test/fixtures.ts",
  "packages/cli/test/up-people.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/up-resources.test.ts:packages/resources/test/fixture.ts",
  "packages/cli/test/up-resources.test.ts:packages/workflow/test/fixture.ts",
  "packages/cli/test/up-ssh-fixture.ts:packages/agent-stage/test/support.ts",
  "packages/cli/test/up-wave3.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/up-wave3.test.ts:packages/linear/test/fixtures/linear.ts",
  "packages/cli/test/up-wave3.test.ts:packages/slack/test/fake-slack.ts",
  "packages/cli/test/up-wave3.test.ts:packages/slack/test/fixtures.ts",
  "packages/cli/test/up-wave4-wiring.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/up-wave4-wiring.test.ts:packages/agent-stage/test/support.ts",
  "packages/cli/test/up-wave4-wiring.test.ts:packages/sync/test/support.ts",
  "packages/cli/test/wave4/support.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/worker-docker-routes.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/cli/test/worker-docker-routes.test.ts:packages/agent-stage/test/support.ts",
  "packages/cli/test/worker-docker-routes.test.ts:packages/model-proxy/test/fake-upstream.ts",
  "packages/cli/test/worker-leases.test.ts:packages/agent-stage/test/support.ts",
  "packages/core/test/legacy.test.ts:packages/store/test/phase1.ts",
  "packages/core/test/upgrade.test.ts:packages/store/test/phase1.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/agent-stage/test/support.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/cli/test/serve-workers/git-rpc.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/context/test/helpers.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/core/test/stores.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/workflow/test/dispatch-fakes.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/workflow/test/fixture.ts",
  "packages/factory-mcp/test/session-route.test.ts:packages/context/test/helpers.ts",
  "packages/factory-mcp/test/session-route.test.ts:packages/workflow/test/fixture.ts",
  "packages/intake/test/issues.test.ts:packages/workflow/test/fixture.ts",
  "packages/intake/test/push-matcher.test.ts:packages/workflow/test/fixture.ts",
  "packages/ledger/test/exit-credentials.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/net/test/web-exposure.test.ts:packages/server/test/team-app.ts",
  "packages/notify/test/exit-credentials.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/redteam/test/credentials-world.ts:packages/cli/test/agent-forge.ts",
  "packages/redteam/test/phase2-budgets.test.ts:packages/workflow/test/fixture.ts",
  "packages/redteam/test/phase2-guidance.test.ts:packages/workflow/test/dispatch-harness.ts",
  "packages/redteam/test/phase2-guidance.test.ts:packages/workflow/test/fixture.ts",
  "packages/redteam/test/phase2-people.test.ts:packages/slack/test/fixtures.ts",
  "packages/redteam/test/phase2-people.test.ts:packages/workflow/test/fixture.ts",
  "packages/redteam/test/phase2-policy.test.ts:packages/workflow/test/fixture.ts",
  "packages/redteam/test/phase2-relay.test.ts:packages/intake/test/fixtures/pagerduty.ts",
  "packages/redteam/test/phase2-relay.test.ts:packages/intake/test/fixtures/sentry.ts",
  "packages/redteam/test/phase2-relay.test.ts:packages/workflow/test/fixture.ts",
  "packages/redteam/test/phase2-session-redaction.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/redteam/test/phase2-session-redaction.test.ts:packages/agent-stage/test/support.ts",
  "packages/redteam/test/phase2-spawn.test.ts:packages/workflow/test/fixture.ts",
  "packages/redteam/test/phase2-team.test.ts:packages/slack/test/fixtures.ts",
  "packages/redteam/test/team-world.ts:packages/cli/test/agent-forge.ts",
  "packages/redteam/test/world.ts:packages/cli/test/agent-forge.ts",
  "packages/sandbox/test/gateway.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/sandbox/test/gateway.test.ts:packages/agent-stage/test/support.ts",
  "packages/server/test/retry-effect.test.ts:packages/workflow/test/fixture.ts",
  "packages/slack/test/exit-credentials.test.ts:packages/redteam/test/exit-credentials-canary.ts",
  "packages/store/test/journal.test.ts:packages/core/test/stores.ts",
  "packages/store/test/migrate.test.ts:packages/core/test/stores.ts",
  "packages/store/test/phase1.ts:packages/core/test/stores.ts",
  "packages/store/test/queue.test.ts:packages/core/test/stores.ts",
  "packages/sync/test/baseline.test.ts:packages/core/test/toy.ts",
  "packages/sync/test/baseline.test.ts:packages/store/test/phase1.ts",
  "packages/sync/test/preview-names.test.ts:packages/workflow/test/dispatch-harness.ts",
  "packages/sync/test/preview-names.test.ts:packages/workflow/test/team-fixture.ts",
  "packages/sync/test/reads.test.ts:packages/core/test/toy.ts",
  "packages/sync/test/reads.test.ts:packages/store/test/phase1.ts",
  "packages/sync/test/replica-log.test.ts:packages/core/test/toy.ts",
  "packages/sync/test/replica-log.test.ts:packages/store/test/phase1.ts",
  "packages/sync/test/worker-access.test.ts:packages/workflow/test/fixture.ts",
  "packages/sync/test/worker-blackboard.test.ts:packages/workflow/test/fixture.ts",
  "packages/sync/test/worker-harness.ts:packages/workflow/test/fixture.ts",
  "packages/sync/test/worker-local.test.ts:packages/workflow/test/fixture.ts",
  "packages/verify/test/branch-integrator.test.ts:packages/agent-stage/test/fake-git-proxy.ts",
  "packages/verify/test/fixes.test.ts:packages/judge/test/helpers.ts",
  "packages/verify/test/waiver-credit.test.ts:packages/workflow/test/fixture.ts",
  "packages/verify/test/waiver-credit.test.ts:packages/workflow/test/policy-fixture.ts",
  "packages/workflow/test/admission.test.ts:packages/core/test/stores.ts",
  "packages/workflow/test/store.test.ts:packages/core/test/stores.ts",
  "packages/workflow/test/store.test.ts:packages/core/test/toy.ts",
  // The gateway Docker tests share configuration with the gateway spike.
  "packages/mcp-gateway/test/docker-suite.ts:spikes/gateway/src/config.ts",
  "packages/mcp-gateway/test/fixtures.ts:spikes/gateway/src/config.ts",
  // Integration tests exercise implementation seams that have no public export.
  "packages/cli/test/exit-recovery/scenario.ts:packages/core/src/log.ts",
  "packages/cli/test/team-policy.test.ts:packages/server/src/listeners.ts",
  "packages/cli/test/up-context-prompt.test.ts:packages/agent-stage/src/prompt.ts",
  "packages/cli/test/up-docker-gateway.test.ts:packages/agent-stage/src/sandbox-spec.ts",
  "packages/cli/test/up-resources.test.ts:packages/agent-stage/src/resources.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/cli/src/main.ts",
  "packages/factory-mcp/test/factory.test.ts:packages/cli/src/up-factory-mcp.ts",
  "packages/factory-mcp/test/session-route.test.ts:packages/cli/src/main.ts",
  "packages/factory-mcp/test/session-route.test.ts:packages/cli/src/up-factory-mcp.ts",
  "packages/intake/test/commands.test.ts:packages/cli/src/github-app.ts",
  "packages/intake/test/commands.test.ts:packages/cli/src/up-args.ts",
  "packages/intake/test/commands.test.ts:packages/cli/src/up-verify.ts",
  "packages/intake/test/commands.test.ts:packages/cli/src/up.ts",
  "packages/intake/test/issues.test.ts:packages/cli/src/up-serve-workers.ts",
  "packages/intake/test/review/p1-r1b-intake.test.ts:packages/cli/src/up-verify.ts",
  "packages/net/test/web-exposure.test.ts:packages/cli/src/up-web-tls.ts",
  "packages/net/test/web-exposure.test.ts:packages/server/src/listeners.ts",
  "packages/notify/test/routing.test.ts:packages/server/src/demo-agent.ts",
  "packages/redteam/test/credentials-world.ts:packages/cli/src/up-docker-gateway.ts",
  "packages/redteam/test/credentials-world.ts:packages/cli/src/up.ts",
  "packages/redteam/test/credentials-world.ts:packages/cli/src/worker.ts",
  "packages/redteam/test/mcp-world.ts:packages/cli/src/up-mcp-docker.ts",
  "packages/redteam/test/mcp-world.ts:packages/cli/src/up-mcp.ts",
  "packages/redteam/test/phase2-budgets.test.ts:packages/cli/src/up-policy.ts",
  "packages/redteam/test/phase2-budgets.test.ts:packages/cli/src/up-wave4-budgets.ts",
  "packages/redteam/test/phase2-people.test.ts:packages/cli/src/up-git-proxy.ts",
  "packages/redteam/test/phase2-people.test.ts:packages/cli/src/up-people.ts",
  "packages/redteam/test/phase2-people.test.ts:packages/cli/src/up-serve-workers.ts",
  "packages/redteam/test/phase2-policy.test.ts:packages/cli/src/up-admission.ts",
  "packages/redteam/test/phase2-policy.test.ts:packages/cli/src/up-git-proxy.ts",
  "packages/redteam/test/phase2-team.test.ts:packages/cli/src/replica.ts",
  "packages/redteam/test/phase2-team.test.ts:packages/cli/src/team-client.ts",
  "packages/redteam/test/phase2-team.test.ts:packages/cli/src/up-git-proxy.ts",
  "packages/redteam/test/session-world.ts:packages/cli/src/up-previews.ts",
  "packages/redteam/test/team-world.ts:packages/cli/src/team-client.ts",
  "packages/redteam/test/team-world.ts:packages/cli/src/up-git-proxy.ts",
  "packages/redteam/test/team-world.ts:packages/cli/src/up.ts",
  "packages/redteam/test/world.ts:packages/cli/src/up-docker-gateway.ts",
  "packages/redteam/test/world.ts:packages/cli/src/up-git-proxy.ts",
  "packages/redteam/test/world.ts:packages/cli/src/up.ts",
]);

function moduleSpecifier(node: Node) {
  if (isImportDeclaration(node) || isExportDeclaration(node)) return node.moduleSpecifier;
  if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference))
    return node.moduleReference.expression;
  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (
    isCallExpression(node) &&
    (node.expression.kind === SyntaxKind.ImportKeyword ||
      (isIdentifier(node.expression) && node.expression.text === "require"))
  )
    return node.arguments[0];
}

function toPosixPath(path: string): string {
  return sep === "/" ? path : path.replaceAll(sep, "/");
}

function workspaceDirectory(path: string): string {
  return path.split("/").slice(0, 2).join("/");
}

async function checkWorkspaceImports(root: string): Promise<string[]> {
  const workspaces = new Map<string, Manifest>();
  const files: string[] = [];
  for (const path of globSync("{packages,apps,spikes}/*/package.json", { cwd: root })
    .map(toPosixPath)
    .sort()) {
    const directory = toPosixPath(dirname(path));
    workspaces.set(directory, JSON.parse(readFileSync(join(root, path), "utf8")) as Manifest);
    if (directory.startsWith("spikes/")) continue;
    files.push(
      ...globSync(`${directory}/{src,test}/**/*.{ts,tsx}`, { cwd: root }).map(toPosixPath).sort(),
    );
  }
  if (files.length === 0) return [];

  // Ask the repository's TS compiler for syntax trees without resolving or typechecking imports.
  const temp = mkdtempSync(join(tmpdir(), "sf-workspace-imports-"));
  const api = new API();
  try {
    const config = join(temp, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        files: files.map((file) => join(root, file)),
        compilerOptions: { jsx: "preserve", noResolve: true, noLib: true, types: [] },
      }),
    );
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    try {
      const [project] = snapshot.getProjects();
      if (!project) throw new Error("TypeScript did not open the workspace import check project");
      const violations: string[] = [];
      for (const file of files) {
        const source = await project.program.getSourceFile(join(root, file));
        if (!source) throw new Error(`TypeScript did not load ${file}`);
        const owner = workspaceDirectory(file);
        const manifest = workspaces.get(owner);
        if (!manifest) throw new Error(`Missing workspace manifest for ${file}`);
        const declared = {
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        };

        const visit = (node: Node): Node => {
          const specifier = moduleSpecifier(node);
          if (
            specifier &&
            (isStringLiteral(specifier) || isNoSubstitutionTemplateLiteral(specifier))
          ) {
            const spec = specifier.text;
            const line = source.getLineAndCharacterOfPosition(specifier.end - 1).line;
            const location = `${file}:${line + 1}`;
            if (/^\.\.?($|\/)/.test(spec)) {
              const target = toPosixPath(relative(root, resolve(root, dirname(file), spec)));
              const other = workspaces.get(workspaceDirectory(target));
              if (other && other !== manifest && !allowedTestImports.has(`${file}:${target}`)) {
                violations.push(
                  `${location}: ${spec} crosses into ${other.name}. Use a public package export.`,
                );
              }
            } else if (spec.startsWith("@agentrail/")) {
              const dependency = spec.split("/").slice(0, 2).join("/");
              if (dependency !== manifest.name && !Object.hasOwn(declared, dependency)) {
                violations.push(
                  `${location}: ${spec} is undeclared. Add ${dependency} to ${owner}/package.json.`,
                );
              }
            }
          }
          return visitEachChild(node, visit);
        };
        visit(source);
      }
      return violations;
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

const root = resolve(process.argv[2] ?? fileURLToPath(new URL("../../", import.meta.url)));
const violations = await checkWorkspaceImports(root);
if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else {
  console.log("workspace-imports: all imports respect package boundaries");
}
