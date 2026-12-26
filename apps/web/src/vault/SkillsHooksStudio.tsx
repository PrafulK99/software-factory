import { useMemo, useState } from "react";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import { CodeBlock } from "../components/ui/code-block.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { SegmentedControl } from "../components/ui/segmented-control.tsx";
import {
  CONNECTOR_CATALOG,
  type ConnectorCategory,
  type ConnectorHealth,
  type ConnectorId,
  type ConnectorStatusView,
  type HookEntry,
  type HookTrustState,
  mergeConnectorStatuses,
  type PluginManifestView,
  type SkillEntry,
  validatePluginManifest,
} from "./model.ts";

export type StudioTab = "skills" | "guides" | "hooks" | "plugins";

export type SkillsHooksStudioProps = {
  /** Repository skills and agent guides. */
  skills: readonly SkillEntry[];
  /** False when nothing reads the repository's skills: an empty tab would say there are none. */
  skillsTab?: boolean;
  /** Left out when nothing reads them, which hides the tab. An empty list says there are none. */
  hooks?: readonly HookEntry[];
  /** Left out when nothing reads them, which hides the section. */
  plugins?: readonly PluginManifestView[];
  connectors?: readonly Partial<ConnectorStatusView>[];
  defaultTab?: StudioTab;
  onApproveHookDigest?: (hook: HookEntry) => void;
  onConnectConnector?: (connectorId: ConnectorId) => void;
  className?: string;
};

const TRUST_META: Record<HookTrustState, { label: string; tone: BadgeTone }> = {
  committed_head: { label: "Committed HEAD", tone: "success" },
  approved_digest: { label: "Approved digest", tone: "info" },
  untrusted_working_tree: { label: "Untrusted working tree", tone: "warning" },
};

const CONNECTOR_HEALTH_META: Record<ConnectorHealth, { label: string; tone: BadgeTone }> = {
  connected: { label: "Connected", tone: "success" },
  disconnected: { label: "Not connected", tone: "neutral" },
  degraded: { label: "Degraded", tone: "warning" },
  needs_auth: { label: "Needs auth", tone: "danger" },
};

const CATEGORY_LABEL: Record<ConnectorCategory, string> = {
  forge: "Forge",
  issue_tracker: "Issues",
  messaging: "Messaging",
  incident: "Incidents",
};

export function SkillsHooksStudio({
  skills,
  skillsTab = true,
  hooks,
  plugins,
  connectors = [],
  defaultTab = skillsTab ? "skills" : "guides",
  onApproveHookDigest,
  onConnectConnector,
  className,
}: SkillsHooksStudioProps) {
  const [tab, setTab] = useState<StudioTab>(defaultTab);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<"all" | ConnectorCategory>("all");

  const repoSkills = useMemo(() => skills.filter((s) => s.source === "repo_skills"), [skills]);
  const agentGuides = useMemo(
    () => skills.filter((s) => s.source === "agents_md" || s.source === "factory_agents"),
    [skills],
  );

  const mergedConnectors = useMemo(
    () => (connectors.length > 0 ? mergeConnectorStatuses(connectors) : [...CONNECTOR_CATALOG]),
    [connectors],
  );

  const visibleConnectors = useMemo(
    () =>
      categoryFilter === "all"
        ? mergedConnectors
        : mergedConnectors.filter((c) => c.category === categoryFilter),
    [mergedConnectors, categoryFilter],
  );

  const activeSkillList = tab === "skills" ? repoSkills : agentGuides;
  const selectedSkill =
    activeSkillList.find((s) => s.id === selectedSkillId) ?? activeSkillList[0] ?? null;

  const complete = skillsTab && hooks !== undefined && plugins !== undefined;
  const title = complete ? "Skills, Hooks & Plugin Studio" : "Agent guides and connectors";

  return (
    <>
      <style href="sf-skills-hooks-studio" precedence="default">
        {studioCss}
      </style>
      <section className={["sf-studio", className].filter(Boolean).join(" ")} aria-label={title}>
        <header className="sf-studio__header">
          <div>
            <h2 className="sf-studio__title">{title}</h2>
            <p className="sf-muted sf-studio__sub">
              {complete
                ? "Inspect repository skills, agent guidelines, committed worktree hooks, declarative MCP plugins, and forge/messaging connectors."
                : "Inspect agent guidelines and forge/messaging connectors."}
            </p>
          </div>
          <SegmentedControl<StudioTab>
            kind="tabs"
            size="sm"
            aria-label="Studio sections"
            value={tab}
            onChange={(next) => {
              setTab(next);
              setSelectedSkillId(null);
            }}
            options={[
              ...(skillsTab
                ? [{ value: "skills" as const, label: "Skills", count: repoSkills.length }]
                : []),
              { value: "guides", label: "AGENTS.md & Agents", count: agentGuides.length },
              ...(hooks
                ? [{ value: "hooks" as const, label: "Worktree Hooks", count: hooks.length }]
                : []),
              {
                value: "plugins",
                label: plugins ? "Plugins & Connectors" : "Connectors",
                count: (plugins?.length ?? 0) + mergedConnectors.length,
              },
            ]}
          />
        </header>

        {(tab === "skills" || tab === "guides") && (
          <div className="sf-studio__split">
            {activeSkillList.length === 0 ? (
              <EmptyState
                title={tab === "skills" ? "No repository skills found" : "No agent guides found"}
                text={
                  tab === "skills"
                    ? "Add skill files under skills/ to expose reusable procedures to workspace agents."
                    : "Add AGENTS.md or .factory/agents/*.md files to document repository rules."
                }
              />
            ) : (
              <>
                <ul
                  className="sf-studio__list"
                  aria-label={tab === "skills" ? "Skills" : "Agent guides"}
                >
                  {activeSkillList.map((entry) => (
                    <li key={entry.id}>
                      <Card interactive selected={selectedSkill?.id === entry.id}>
                        <CardHeader
                          title={
                            <button
                              type="button"
                              className="sf-studio__item-btn"
                              aria-pressed={selectedSkill?.id === entry.id}
                              onClick={() => setSelectedSkillId(entry.id)}
                            >
                              {entry.name}
                            </button>
                          }
                          description={<code>{entry.path}</code>}
                          action={
                            <Badge tone="neutral">
                              {entry.source === "repo_skills"
                                ? "skill"
                                : entry.source === "agents_md"
                                  ? "AGENTS.md"
                                  : ".factory/agents"}
                            </Badge>
                          }
                        />
                        <CardContent>
                          <p className="sf-studio__desc">{entry.description}</p>
                        </CardContent>
                      </Card>
                    </li>
                  ))}
                </ul>

                {selectedSkill && (
                  <div className="sf-studio__preview">
                    <Card>
                      <CardHeader
                        title={selectedSkill.name}
                        description={<code>{selectedSkill.path}</code>}
                        action={
                          selectedSkill.updatedAt ? (
                            <Badge tone="neutral">{selectedSkill.updatedAt}</Badge>
                          ) : undefined
                        }
                      />
                      <CardContent>
                        <p className="sf-studio__desc">{selectedSkill.description}</p>
                        {selectedSkill.triggers && selectedSkill.triggers.length > 0 && (
                          <div className="sf-studio__pills">
                            {selectedSkill.triggers.map((tr) => (
                              <Badge key={tr} tone="info">
                                {tr}
                              </Badge>
                            ))}
                          </div>
                        )}
                        {selectedSkill.previewMarkdown && (
                          <div className="sf-studio__code">
                            <CodeBlock
                              filename={selectedSkill.path}
                              language="markdown"
                              code={selectedSkill.previewMarkdown}
                              maxHeight={320}
                            />
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tab === "hooks" && hooks && (
          <div className="sf-studio__stack">
            <div className="sf-studio__trust-note" role="note">
              <Badge tone="info">Committed-HEAD trust</Badge>
              <span>
                Worktree hooks from <code>.factory/worktree.yaml</code> are loaded from the trusted
                base commit and verified by content digest. In Governed mode, hooks run inside the
                sandbox — never on the host.
              </span>
            </div>

            {hooks.length === 0 ? (
              <EmptyState
                title="No worktree hooks declared"
                text="Declare setup, teardown, or shared cache rules in .factory/worktree.yaml."
              />
            ) : (
              <ul className="sf-studio__list" aria-label="Worktree hooks">
                {hooks.map((hook) => {
                  const trustMeta = TRUST_META[hook.trust];
                  return (
                    <li key={hook.id}>
                      <Card>
                        <CardHeader
                          title={<code>{hook.phase}</code>}
                          description={
                            <span className="sf-studio__meta-row">
                              <code>{hook.sourcePath}</code>
                              {hook.contentDigest && (
                                <span className="sf-muted sf-mono">
                                  digest: {hook.contentDigest.slice(0, 16)}
                                </span>
                              )}
                            </span>
                          }
                          action={
                            <div className="sf-studio__pills">
                              <Badge tone={trustMeta.tone}>{trustMeta.label}</Badge>
                              <Badge tone={hook.executionTarget === "sandbox" ? "info" : "warning"}>
                                {hook.executionTarget === "sandbox"
                                  ? "Governed Sandbox"
                                  : "Host (requires consent)"}
                              </Badge>
                            </div>
                          }
                        />
                        <CardContent>
                          {hook.description && (
                            <p className="sf-studio__desc">{hook.description}</p>
                          )}
                          <CodeBlock
                            filename={`${hook.sourcePath} (${hook.phase})`}
                            language="bash"
                            code={hook.commands.join("\n")}
                          />
                          {hook.trust === "untrusted_working_tree" && onApproveHookDigest && (
                            <div className="sf-studio__hook-actions">
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => onApproveHookDigest(hook)}
                              >
                                Approve digest for this commit
                              </Button>
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {tab === "plugins" && (
          <div className="sf-studio__stack">
            {plugins && (
              <section aria-label="Declarative workspace plugins" className="sf-studio__section">
                <h3 className="sf-studio__h">
                  Declarative MCP &amp; Panel Plugins ({plugins.length})
                </h3>
                {plugins.length === 0 ? (
                  <EmptyState
                    title="No workspace plugins installed"
                    text="Declarative plugins expose MCP tools, resources, or UI panels without arbitrary host shell execution."
                    bare
                  />
                ) : (
                  <div className="sf-studio__grid">
                    {plugins.map((plugin) => {
                      const check = validatePluginManifest(plugin);
                      return (
                        <Card key={plugin.id}>
                          <CardHeader
                            title={plugin.name}
                            description={
                              <span className="sf-mono">
                                {plugin.id} · v{plugin.version}
                              </span>
                            }
                            action={
                              <Badge tone={check.ok ? "success" : "danger"}>
                                {check.ok ? "Manifest verified" : "Invalid manifest"}
                              </Badge>
                            }
                          />
                          <CardContent>
                            <p className="sf-studio__desc">{plugin.description}</p>
                            <div className="sf-studio__pills">
                              {plugin.capabilities.map((cap) => (
                                <Badge key={cap} tone="info">
                                  {cap}
                                </Badge>
                              ))}
                              {plugin.mcpServer && (
                                <Badge tone="purple">{plugin.mcpServer.transport}</Badge>
                              )}
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            <section aria-label="Forge and messaging connectors" className="sf-studio__section">
              <div className="sf-studio__conn-head">
                <h3 className="sf-studio__h">
                  Connectors ({mergedConnectors.filter((c) => c.status === "connected").length}/
                  {mergedConnectors.length} connected)
                </h3>
                <SegmentedControl<"all" | ConnectorCategory>
                  size="sm"
                  aria-label="Connector category filter"
                  value={categoryFilter}
                  onChange={setCategoryFilter}
                  options={[
                    { value: "all", label: "All" },
                    { value: "forge", label: "Forges" },
                    { value: "issue_tracker", label: "Issues" },
                    { value: "messaging", label: "Messaging" },
                    { value: "incident", label: "Incidents" },
                  ]}
                />
              </div>

              <div className="sf-studio__grid">
                {visibleConnectors.map((conn) => {
                  const health = CONNECTOR_HEALTH_META[conn.status];
                  return (
                    <Card key={conn.id}>
                      <CardHeader
                        title={conn.name}
                        description={CATEGORY_LABEL[conn.category]}
                        action={
                          <Badge tone={health.tone} dot={conn.status === "connected"}>
                            {health.label}
                          </Badge>
                        }
                      />
                      <CardContent>
                        <p className="sf-studio__desc">{conn.description}</p>
                        {conn.error && (
                          <p className="sf-studio__error" role="alert">
                            {conn.error}
                          </p>
                        )}
                        <div className="sf-studio__conn-foot">
                          {conn.scope && <Badge tone="neutral">{`${conn.scope} grant`}</Badge>}
                          {onConnectConnector && (
                            <Button
                              variant={conn.status === "connected" ? "ghost" : "secondary"}
                              size="sm"
                              onClick={() => onConnectConnector(conn.id)}
                            >
                              {conn.status === "connected" ? "Configure" : "Connect"}
                            </Button>
                          )}
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            </section>
          </div>
        )}
      </section>
    </>
  );
}

const studioCss = /* css */ `
.sf-studio {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  font-family: var(--sf-font);
  color: var(--sf-ink);
}

.sf-studio__header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.75rem;
  border: 1px solid var(--sf-border);
  border-radius: var(--sf-radius);
  background: var(--sf-surface);
}

.sf-studio__title {
  margin: 0;
  font-family: var(--sf-display);
  font-size: 0.95rem;
  font-weight: 600;
}

.sf-studio__sub {
  margin: 0.2rem 0 0;
  font-size: 0.8rem;
}

.sf-studio__split {
  display: grid;
  grid-template-columns: minmax(260px, 340px) minmax(0, 1fr);
  gap: 0.75rem;
}

@media (max-width: 860px) {
  .sf-studio__split {
    grid-template-columns: minmax(0, 1fr);
  }
}

.sf-studio__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.sf-studio__item-btn {
  all: unset;
  cursor: pointer;
  color: inherit;
  font: inherit;
}

.sf-studio__item-btn:focus-visible {
  outline: 2px solid var(--sf-focus);
  outline-offset: 2px;
  border-radius: var(--sf-radius-sm);
}

.sf-studio__desc {
  margin: 0;
  font-size: 0.82rem;
  color: var(--sf-muted);
  line-height: 1.45;
}

.sf-studio__pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.5rem;
}

.sf-studio__code {
  margin-top: 0.65rem;
}

.sf-studio__stack {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
}

.sf-studio__trust-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.55rem;
  padding: 0.55rem 0.75rem;
  border-radius: var(--sf-radius);
  background: var(--sf-running-bg);
  color: var(--sf-running-fg);
  font-size: 0.8rem;
}

.sf-studio__meta-row {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.sf-studio__hook-actions {
  margin-top: 0.6rem;
}

.sf-studio__section {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.sf-studio__h {
  margin: 0;
  font-family: var(--sf-display);
  font-size: 0.85rem;
  font-weight: 600;
}

.sf-studio__conn-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.sf-studio__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 0.65rem;
}

.sf-studio__conn-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-top: 0.6rem;
}

.sf-studio__error {
  margin: 0.4rem 0 0;
  font-size: 0.78rem;
  color: var(--sf-fail-fg);
}
`;
