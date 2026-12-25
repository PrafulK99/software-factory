/**
 * `/workspace`: worktrees and runs on the left, split panes of terminals, conversations and diffs
 * on the right. In the desktop app it works on this computer through the workspace daemon; in a
 * browser it shows the factory's runs only.
 */
import {
  type ContextSearchHit,
  type RunSummary as ContractRunSummary,
  type DaemonPtySessionView,
  type DesignModeElementPayload,
  parseDesignModeElementPayload,
  type SessionVaultHit,
} from "@agentrail/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  type DragEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { LiveSession } from "../components/agent/LiveSession.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { type CommandGroup, CommandMenu } from "../components/ui/command-menu.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "../components/ui/resizable.tsx";
import { toast } from "../components/ui/toaster.tsx";
import type { FactoryClient } from "../data/client.ts";
import { useFactory, useRun, useRuns } from "../data/react.tsx";
import {
  CoordinatorDagView,
  type CoordinatorTreeNode,
  type FleetDispatchPlan,
  FleetLauncherModal,
  type FleetVariantPlan,
} from "../fleet/index.ts";
import { DESIGN_MODE_PICKER_SNIPPET, parseDesignCapture } from "../model/design-mode.ts";
import { isFinal } from "../model/states.ts";
import type { RunDetail, RunSummary } from "../model/types.ts";
import {
  BrowserPreviewPane,
  buildPreviewTargets,
  type DesignAnnotation,
  type DesignModePromptResult,
  type PreviewTarget,
} from "../preview/index.ts";
import {
  CONNECTOR_CATALOG,
  type ConnectorStatusView,
  type RankedVaultHit,
  SessionVaultPanel,
  type SkillEntry,
  SkillsHooksStudio,
} from "../vault/index.ts";
import { CodeDiffPane, ComparePane } from "./CodeDiffPane.tsx";
import {
  type AgentrailDesktop,
  type DaemonCall,
  type DesktopState,
  desktopBridge,
  type LaunchProfile,
  type RepoView,
  type WindowTab,
} from "./desktop.ts";
import type { DiffAnnotationDraft } from "./diff-model.ts";
import {
  createSession,
  createWorktree,
  demoHost,
  removeWorktree,
  sendFrame,
  type WorkspaceHost,
} from "./host.ts";
import {
  activePane,
  activeTab,
  chatTab,
  closePane,
  closeTab,
  compareTab,
  diffTab,
  extractTab,
  findTab,
  focusPane,
  type Layout,
  layoutFromRoutes,
  moveTab,
  openTab,
  type Pane,
  type PaneTab,
  panes,
  parseLayout,
  parseSearch,
  repoGroups,
  resizeSplit,
  type SplitNode,
  sessionTab,
  setMode,
  splitPane,
  tabFromSearch,
  tabRoute,
  toggledMode,
  unreadLabel,
  updateTab,
  type WorkspaceSearch,
} from "./model.ts";
import { TerminalPane } from "./TerminalPane.tsx";
import { useWorkspace } from "./use-workspace.ts";
import { WorktreeSidebar } from "./WorktreeSidebar.tsx";
import "./workspace.css";

const STORE = "agentrail.workspace.layouts";
const MAX_STORED = 24;

/** Layouts by window, the latest last. A browser's storage may be off or full. */
function storedLayouts(): [string, unknown][] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    return Array.isArray(value) ? value.filter((v) => Array.isArray(v) && v.length === 2) : [];
  } catch {
    return [];
  }
}
function storeLayout(windowId: string, layout: Layout) {
  const others = storedLayouts().filter(([id]) => id !== windowId);
  try {
    localStorage.setItem(STORE, JSON.stringify([...others, [windowId, layout]].slice(-MAX_STORED)));
  } catch {
    // The layout is a convenience
  }
}

const NARROW = "(max-width: 860px)";
const useNarrow = () =>
  useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(NARROW);
      query.addEventListener("change", changed);
      return () => query.removeEventListener("change", changed);
    },
    () => window.matchMedia(NARROW).matches,
    () => false,
  );

export function WorkspaceScreen({ search = {} }: { search?: WorkspaceSearch }) {
  const desktop = desktopBridge();
  const [state, setState] = useState<DesktopState>();
  useEffect(() => {
    if (!desktop) return;
    const stop = desktop.onState(setState);
    void desktop.state().then(setState);
    return stop;
  }, [desktop]);
  // Which window this is decides which layout it shows
  if (desktop && !state) return <p className="sf-muted ws-pad">Opening the workspace…</p>;
  return <Workspace search={search} desktop={desktop} state={state} />;
}

function startingLayout(state: DesktopState | undefined): Layout {
  const stored = storedLayouts().find(([id]) => id === (state?.windowId ?? "browser"));
  if (stored) return parseLayout(stored[1]);
  // The app's address changes when it restarts, and with it this page's storage. The desktop app
  // remembers each window's tabs.
  return layoutFromRoutes(state?.tabs ?? [], state?.activeTabId);
}

function Workspace({
  search,
  desktop,
  state,
}: {
  search: WorkspaceSearch;
  desktop?: AgentrailDesktop;
  state?: DesktopState;
}) {
  const { client } = useFactory();
  const navigate = useNavigate();
  const narrow = useNarrow();
  const windowId = state?.windowId ?? "browser";
  const localDesktop = state?.mode !== "remote" && state?.mode !== "hosted" ? desktop : undefined;
  const host = useMemo<WorkspaceHost | undefined>(
    () =>
      client.source === "fixtures"
        ? demoHost()
        : localDesktop
          ? { kind: "desktop", daemon: localDesktop.daemon, repos: localDesktop.repos }
          : undefined,
    [client.source, localDesktop],
  );
  const data = useWorkspace(host);
  const runs = useRuns();
  const [layout, setLayout] = useState(() => startingLayout(state));
  const [drafts, setDrafts] = useState<Record<string, DiffAnnotationDraft[]>>({});
  const [finding, setFinding] = useState(false);
  const [sideOpen, setSideOpen] = useState(true);
  const [file, setFile] = useState<{ runId: string; path: string }>();
  const [tool, setTool] = useState<Tool>();
  const [launching, setLaunching] = useState(false);
  const [vaultAsks, setVaultAsks] = useState(0);

  const sessions = useMemo(() => data.sessions ?? [], [data.sessions]);
  const { reloadSessions, reloadWorktrees } = data;
  const groups = useMemo(
    () =>
      repoGroups({
        repos: data.repos,
        worktrees: data.worktrees,
        statuses: data.statuses,
        sessions,
        runs: runs.data ?? [],
      }),
    [data.repos, data.worktrees, data.statuses, sessions, runs.data],
  );

  // A link, a notification or a torn-off tab says what to show
  const wanted = tabRouteOf(search);
  useEffect(() => {
    const tab =
      wanted && tabFromSearch(parseSearch(Object.fromEntries(new URLSearchParams(wanted))));
    if (tab) setLayout((l) => openTab(l, tab));
  }, [wanted]);

  const titleOf = useCallback(
    (tab: PaneTab): string => {
      const { content } = tab;
      if (content.kind === "session")
        return sessions.find((s) => s.id === content.sessionId)?.title || tab.title;
      if (content.kind === "compare") return tab.title;
      const title = runs.data?.find((r) => r.id === content.runId)?.title ?? tab.title;
      return content.kind === "diff" ? `Diff: ${title}` : title;
    },
    [sessions, runs.data],
  );
  const windowTab = useCallback(
    (tab: PaneTab): WindowTab => ({
      id: tab.id,
      kind: tab.content.kind === "session" || tab.content.kind === "chat" ? "session" : "diff",
      title: titleOf(tab).slice(0, 200),
      route: tabRoute(tab),
    }),
    [titleOf],
  );

  useEffect(() => storeLayout(windowId, layout), [windowId, layout]);
  const reported = useRef("");
  useEffect(() => {
    if (!desktop) return;
    const tabs = panes(layout.root).flatMap((p) => p.tabs.map(windowTab));
    const active = activeTab(activePane(layout))?.id;
    const text = JSON.stringify([tabs, active]);
    if (text === reported.current) return;
    reported.current = text;
    void desktop.reportTabs(tabs, active);
  }, [desktop, layout, windowTab]);

  const tearOff = async (tabId: string, at: { x: number; y: number }) => {
    const found = findTab(layout, tabId);
    if (!desktop || !found) return;
    const result = await desktop.tearOffTab(windowTab(found.tab), at);
    if (result.ok) setLayout((l) => extractTab(l, tabId).layout);
    else toast.error("The tab could not be moved", { description: result.error });
  };
  const dock = async (tabId: string) => {
    const result = await desktop?.dockTab(tabId);
    if (result?.ok) setLayout((l) => closeTab(l, tabId));
    else if (result) toast.error("The tab could not be moved", { description: result.error });
  };
  useEffect(
    () =>
      desktop?.onTabDocked((docked) => {
        const query = new URL(docked.route, "http://workspace.invalid").searchParams;
        const tab = tabFromSearch(parseSearch(Object.fromEntries(query)));
        if (tab) setLayout((l) => openTab(l, { ...tab, title: docked.title }));
      }),
    [desktop],
  );

  const command = (name: string) => {
    if (name === "split-right" || name === "split-down")
      setLayout((l) =>
        splitPane(l, l.activePaneId, name === "split-right" ? "horizontal" : "vertical"),
      );
    else if (name === "close-pane")
      setLayout((l) => {
        const tab = activeTab(activePane(l));
        return tab ? closeTab(l, tab.id) : closePane(l, l.activePaneId);
      });
    else if (name === "toggle-chat-terminal")
      setLayout((l) => {
        const tab = activeTab(activePane(l));
        return tab?.content.kind === "session"
          ? setMode(l, tab.id, toggledMode(tab.content.mode))
          : l;
      });
    else if (name === "find-file" || name === "new-tab") setFinding(true);
    else if (name === "vault") {
      setTool("vault");
      setVaultAsks((n) => n + 1);
    } else if (name === "command-palette")
      // The shell owns the palette and listens for its key
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
  };
  const run = useRef(command);
  run.current = command;
  useEffect(() => {
    if (desktop) return desktop.onCommand((name) => run.current(name));
    // In the desktop app the menu has this shortcut
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        run.current("find-file");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [desktop]);
  useEffect(() => {
    // Not in the desktop app's menu, so the page listens in both places
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        run.current("vault");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const open = (tab: PaneTab) => {
    setLayout((l) => openTab(l, tab));
    if (narrow) {
      setSideOpen(false);
      setTool(undefined);
    }
  };
  const openRun = (id: string, title?: string) =>
    open(chatTab(runs.data?.find((r) => r.id === id) ?? { id, title: title ?? id }));
  const local = host && {
    onAddRepo: async () => {
      const result = await host.repos.add();
      if (!result.ok) toast.error("No repository was added", { description: result.error });
      reloadWorktrees();
    },
    onAllowDirectLocal: async (root: string) => {
      await host.repos.allowDirectLocal(root);
      reloadWorktrees();
    },
    onCreateWorktree: async (request: { repoRoot: string; branch: string; baseRef?: string }) => {
      const result = await createWorktree(host, request);
      reloadWorktrees();
      return result;
    },
    onRemoveWorktree: async (path: string) => {
      const result = await removeWorktree(host, path);
      reloadWorktrees();
      return result;
    },
    onLaunch: async (input: Omit<Parameters<typeof createSession>[1], "mode">) => {
      const result = await createSession(host, { ...input, mode: "local_byos" });
      if (result.ok) open(sessionTab(result.value));
      reloadSessions();
      return result;
    },
    onOpenSession: (session: (typeof sessions)[number]) => open(sessionTab(session)),
  };

  const current = activeTab(activePane(layout));
  const content = current?.content;
  const selected =
    content?.kind === "session"
      ? content.sessionId
      : content && content.kind !== "compare"
        ? content.runId
        : undefined;
  const shownRun = runs.data?.find(
    (r) =>
      r.id ===
      (content?.kind === "session"
        ? sessions.find((s) => s.id === content.sessionId)?.runId
        : content?.kind === "compare"
          ? undefined
          : content?.runId),
  );
  const launch = async (plan: FleetDispatchPlan) => {
    const launched = await launchFleet({ client, plan, ...(host ? { host } : {}) });
    const count = launched.started.length;
    const some = `${count} of ${plan.variants.length} agents started`;
    if (launched.problems.length > 0)
      toast.error(some, { description: launched.problems.join(" ") });
    else toast.success(some, { description: launched.note });
    setTool("fleet");
    reloadSessions();
    reloadWorktrees();
  };
  const remote = search.host ? sessions.filter((s) => s.hostId === search.host) : [];

  const renderTab = (pane: Pane, tab: PaneTab): ReactNode => {
    const shown = tab.content;
    if (shown.kind === "session") {
      const session = sessions.find((s) => s.id === shown.sessionId);
      if (host && session)
        return (
          <TerminalPane
            key={session.id}
            host={host}
            session={session}
            mode={shown.mode}
            onMode={(mode) => setLayout((l) => setMode(l, tab.id, mode))}
            active={pane.id === layout.activePaneId}
            onChanged={reloadSessions}
          />
        );
      return (
        <EmptyState
          bare
          title={
            !host
              ? "This session is on a computer"
              : data.sessions
                ? "Session not found"
                : "Connecting…"
          }
          text={
            !host
              ? "Open it in the AgentRail desktop app on that computer."
              : (data.problem ?? (data.sessions ? "It ended, or was started elsewhere." : ""))
          }
        />
      );
    }
    if (shown.kind === "compare")
      return (
        <ComparePane
          left={shown.left}
          right={shown.right}
          onChange={(left, right) =>
            setLayout((l) => updateTab(l, tab.id, () => compareTab(left, right)))
          }
        />
      );
    return (
      <RunPane key={shown.runId} runId={shown.runId}>
        {(detail) =>
          shown.kind === "chat" ? (
            <RunChat run={detail} onDiff={() => open(diffTab(detail))} />
          ) : (
            <CodeDiffPane
              run={detail}
              drafts={drafts[detail.id] ?? []}
              onDrafts={(next) => setDrafts((all) => ({ ...all, [detail.id]: next }))}
              session={sessions.find((s) => s.runId === detail.id)}
              {...(host ? { host } : {})}
              {...(file?.runId === detail.id ? { selectedPath: file.path } : {})}
            />
          )
        }
      </RunPane>
    );
  };

  const sidebar = (
    <WorktreeSidebar
      groups={groups}
      selected={selected}
      onOpenRun={(r, view) => open(view === "chat" ? chatTab(r) : diffTab(r))}
      {...(local ? { local } : {})}
    />
  );
  const tree = (
    <PaneTree
      node={layout.root}
      layout={layout}
      titleOf={titleOf}
      unreadOf={(tab) =>
        tab.content.kind === "session"
          ? (sessions.find((s) => s.id === (tab.content as { sessionId: string }).sessionId)
              ?.unreadCount ?? 0)
          : 0
      }
      renderTab={renderTab}
      onLayout={setLayout}
      {...(desktop
        ? { onTearOff: (id: string, at: { x: number; y: number }) => void tearOff(id, at) }
        : {})}
    />
  );

  const close = () => setTool(undefined);
  const docked =
    tool === "preview" ? (
      <PreviewTool
        client={client}
        {...(shownRun ? { run: shownRun } : {})}
        target={designTarget(content, { sessions, runs: runs.data ?? [] })}
        {...(host ? { host } : {})}
        onRun={openRun}
        onClose={close}
      />
    ) : tool === "fleet" ? (
      <AgentsTool
        runs={runs.data ?? []}
        sessions={sessions}
        selected={selected}
        onOpenRun={openRun}
        onOpenSession={(s) => open(sessionTab(s))}
        onCompare={(left, right) => open(compareTab(left, right))}
        onLaunch={() => setLaunching(true)}
        onClose={close}
      />
    ) : tool === "vault" ? (
      <VaultTool
        client={client}
        {...(host ? { host } : {})}
        runs={runs.data ?? []}
        sessions={sessions}
        asks={vaultAsks}
        onOpen={(hit) => {
          const session = sessions.find((s) => s.id === hit.sessionId);
          if (hit.source === "pty" && session) open(sessionTab(session));
          else if (hit.source === "pty")
            toast.error("This session has ended", { description: hit.title });
          else if (hit.source === "run" && hit.runId) openRun(hit.runId, hit.title);
          else void navigate({ to: "/context" });
        }}
        onClose={close}
      />
    ) : tool === "studio" ? (
      <StudioTool
        client={client}
        onConnect={() => void navigate({ to: "/connections" })}
        onClose={close}
      />
    ) : undefined;

  return (
    <div className="ws" data-testid="workspace">
      <style href="ws-tools" precedence="default">
        {toolCss}
      </style>
      <header className="ws-bar">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={sideOpen && !(narrow && tool)}
          onClick={() => {
            // A narrow window shows one thing at a time
            setSideOpen(narrow && tool ? true : !sideOpen);
            if (narrow) setTool(undefined);
          }}
        >
          Worktrees
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setFinding(true)}>
          Open file…
        </Button>
        <Button size="sm" variant="ghost" onClick={() => open(compareTab())}>
          Compare attempts
        </Button>
        <WorkspaceTools
          tool={tool}
          onTool={(next) => (next === "vault" ? command("vault") : setTool(next))}
          onLaunch={() => setLaunching(true)}
        />
        <span className="ws-grow" />
        {host?.kind === "demo" && (
          <Badge tone="warning" title="These sessions and worktrees are made up. Nothing runs.">
            Demo
          </Badge>
        )}
        {host?.kind === "desktop" && data.problem && (
          <span className="ws-bar__problem" role="status">
            Terminals are unavailable: {data.problem}
          </span>
        )}
        <Button size="sm" variant="ghost" onClick={() => command("split-right")}>
          Split right
        </Button>
        <Button size="sm" variant="ghost" onClick={() => command("split-down")}>
          Split down
        </Button>
        {desktop && current && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (windowId === "main" || panes(layout.root).flatMap((p) => p.tabs).length > 1)
                void tearOff(current.id, { x: window.screenX + 80, y: window.screenY + 80 });
              else void dock(current.id);
            }}
          >
            {windowId === "main" || panes(layout.root).flatMap((p) => p.tabs).length > 1
              ? "Move tab to new window"
              : "Move back to main window"}
          </Button>
        )}
      </header>
      {search.host && (
        <p className="ws-code__note" role="status">
          {search.host}: {remote.length === 0 ? "no sessions" : `${remote.length} sessions`}.
          Starting a session on an SSH host is not available yet.
        </p>
      )}
      <div className="ws-body">
        {narrow ? (
          docked ? (
            docked
          ) : sideOpen ? (
            sidebar
          ) : (
            tree
          )
        ) : (
          <ResizablePanelGroup direction="horizontal">
            {sideOpen && (
              <ResizablePanel id="ws-side" defaultSize={24} minSize={15} maxSize={45}>
                {sidebar}
              </ResizablePanel>
            )}
            {sideOpen && <ResizableHandle aria-label="Resize the sidebar" />}
            <ResizablePanel id="ws-main" defaultSize={76}>
              {tree}
            </ResizablePanel>
            {docked && <ResizableHandle aria-label="Resize the tool" />}
            {docked && (
              <ResizablePanel id="ws-tool" defaultSize={60} minSize={20} maxSize={75}>
                {docked}
              </ResizablePanel>
            )}
          </ResizablePanelGroup>
        )}
      </div>
      {launching && (
        <FleetLauncherModal
          open
          onOpenChange={setLaunching}
          defaultRepo={
            shownRun?.workItem.repo ??
            runs.data?.find((r) => r.workItem.repo)?.workItem.repo ??
            data.repos[0]?.root ??
            ""
          }
          allowDirectLocal={data.repos.some((r) => r.directLocal)}
          onLaunch={launch}
        />
      )}
      {finding && (
        <QuickOpen
          groups={quickOpenGroups({
            sessions,
            runs: (runs.data ?? []).filter((r) => !isFinal(r.state)),
          })}
          runId={content?.kind === "chat" || content?.kind === "diff" ? content.runId : undefined}
          onClose={() => setFinding(false)}
          onPick={(id) => {
            setFinding(false);
            const [kind, ...rest] = id.split("|");
            const ref = rest[0] ?? "";
            const picked = runs.data?.find((r) => r.id === ref);
            if (kind === "file") {
              setFile({ runId: ref, path: rest.slice(1).join("|") });
              open(diffTab(picked ?? { id: ref, title: ref }));
            } else if (kind === "run" && picked) open(chatTab(picked));
            else if (kind === "diff" && picked) open(diffTab(picked));
            else if (kind === "session") {
              const session = sessions.find((s) => s.id === ref);
              if (session) open(sessionTab(session));
            } else if (kind === "page") void navigate({ to: "/runs" });
          }}
        />
      )}
    </div>
  );
}

const tabRouteOf = (search: WorkspaceSearch): string => {
  const tab = tabFromSearch(search);
  return tab ? (tabRoute(tab).split("?")[1] ?? "") : "";
};

// ---- panes ------------------------------------------------------------------------------

const TAB_TYPE = "application/x-agentrail-tab";

type TreeProps = {
  layout: Layout;
  titleOf: (tab: PaneTab) => string;
  unreadOf: (tab: PaneTab) => number;
  renderTab: (pane: Pane, tab: PaneTab) => ReactNode;
  onLayout: (change: (layout: Layout) => Layout) => void;
  onTearOff?: (tabId: string, at: { x: number; y: number }) => void;
};

export function PaneTree({ node, ...rest }: { node: SplitNode } & TreeProps) {
  if (node.type === "pane") return <PaneView pane={node} {...rest} />;
  return (
    <ResizablePanelGroup
      key={node.id}
      direction={node.direction}
      onLayout={([first]) =>
        first !== undefined && rest.onLayout((l) => resizeSplit(l, node.id, first / 100))
      }
    >
      <ResizablePanel id={`${node.id}-1`} defaultSize={node.ratio * 100} minSize={10}>
        <PaneTree node={node.first} {...rest} />
      </ResizablePanel>
      <ResizableHandle aria-label="Resize the panes" />
      <ResizablePanel id={`${node.id}-2`} defaultSize={(1 - node.ratio) * 100} minSize={10}>
        <PaneTree node={node.second} {...rest} />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

function PaneView({
  pane,
  layout,
  titleOf,
  unreadOf,
  renderTab,
  onLayout,
  onTearOff,
}: { pane: Pane } & TreeProps) {
  const shown = activeTab(pane);
  const active = pane.id === layout.activePaneId;
  const onDrop = (e: DragEvent, index?: number) => {
    const id = e.dataTransfer.getData(TAB_TYPE);
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    onLayout((l) => moveTab(l, id, pane.id, index));
  };
  const onDragOver = (e: DragEvent) => {
    if (e.dataTransfer.types.includes(TAB_TYPE)) e.preventDefault();
  };
  return (
    <section
      className="ws-pane"
      data-active={active || undefined}
      aria-label={shown ? titleOf(shown) : "Empty pane"}
      onPointerDownCapture={() => onLayout((l) => focusPane(l, pane.id))}
      onFocusCapture={() => onLayout((l) => focusPane(l, pane.id))}
    >
      <div
        className="ws-tabs"
        role="tablist"
        aria-label="Tabs"
        onDragOver={onDragOver}
        onDrop={(e) => onDrop(e)}
      >
        {pane.tabs.map((tab, index) => {
          const unread = tab === shown ? undefined : unreadLabel(unreadOf(tab));
          const title = titleOf(tab);
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: dragging only; the toolbar and the menu move tabs too
            <div
              key={tab.id}
              className="ws-tab"
              role="presentation"
              data-active={tab === shown || undefined}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(TAB_TYPE, tab.id);
                e.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={onDragOver}
              onDrop={(e) => onDrop(e, index)}
              onDragEnd={(e) => {
                const outside =
                  e.screenX < window.screenX ||
                  e.screenY < window.screenY ||
                  e.screenX > window.screenX + window.outerWidth ||
                  e.screenY > window.screenY + window.outerHeight;
                if (outside && e.dataTransfer.dropEffect === "none")
                  onTearOff?.(tab.id, { x: e.screenX, y: e.screenY });
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === shown}
                title={title}
                onClick={() => onLayout((l) => openTab(l, tab))}
              >
                <span>{title}</span>
                {unread && (
                  <Badge tone="info" aria-label={`${unread} unread`}>
                    {unread}
                  </Badge>
                )}
              </button>
              <button
                type="button"
                className="ws-tab__close"
                aria-label={`Close ${title}`}
                onClick={() => onLayout((l) => closeTab(l, tab.id))}
              >
                ×
              </button>
            </div>
          );
        })}
        <span className="ws-grow" />
        {layout.root.type === "split" && (
          <button
            type="button"
            className="ws-tab__close"
            aria-label="Close pane"
            onClick={() => onLayout((l) => closePane(l, pane.id))}
          >
            ×
          </button>
        )}
      </div>
      <div className="ws-pane__body">
        {shown ? (
          renderTab(pane, shown)
        ) : (
          <EmptyState bare title="Nothing open" text="Choose a worktree, a session or a run." />
        )}
      </div>
    </section>
  );
}

function RunPane({ runId, children }: { runId: string; children: (run: RunDetail) => ReactNode }) {
  const { data, error } = useRun(runId);
  if (data) return children(data);
  if (data === null) return <EmptyState bare title="Run not found" text={runId} />;
  return error ? (
    <p className="ws-problem" role="alert">
      {error}
    </p>
  ) : (
    <p className="sf-muted ws-pad">Loading the run…</p>
  );
}

/** A governed run is steered through the factory: its live session, and guidance for it. */
function RunChat({ run, onDiff }: { run: RunDetail; onDiff: () => void }) {
  return (
    <div className="ws-runchat">
      <header className="ws-session__bar">
        <span className="ws-mode" data-mode="sandbox">
          Governed Sandbox
        </span>
        <span className="ws-grow" />
        <Button size="sm" variant="ghost" onClick={onDiff}>
          Diff
        </Button>
        <Link to="/runs/$runId" params={{ runId: run.id }} className="ws-link">
          Open run
        </Link>
      </header>
      <div className="ws-pad">
        <LiveSession run={run} />
      </div>
    </div>
  );
}

// ---- tools beside the panes -------------------------------------------------------------

type Tool = "preview" | "fleet" | "vault" | "studio";

const TOOLS: readonly { id: Tool; label: string; title: string }[] = [
  { id: "preview", label: "Preview", title: "Preview an app and comment on it in Design Mode" },
  { id: "fleet", label: "Agents", title: "Coordinators and their agents" },
  { id: "vault", label: "Session Vault", title: "Search runs, terminals and context (⌘⇧F)" },
  { id: "studio", label: "Guides & connectors", title: "Agent guides and connectors" },
];

/** The toolbar's buttons for what opens beside the panes. A second press closes it. */
export function WorkspaceTools({
  tool,
  onTool,
  onLaunch,
}: {
  tool?: Tool | undefined;
  onTool: (tool: Tool | undefined) => void;
  onLaunch: () => void;
}) {
  return (
    <>
      <Button size="sm" variant="ghost" aria-haspopup="dialog" onClick={onLaunch}>
        Launch fleet…
      </Button>
      {TOOLS.map(({ id, label, title }) => (
        <Button
          key={id}
          size="sm"
          variant="ghost"
          title={title}
          aria-pressed={tool === id}
          {...(id === "vault" ? { "aria-keyshortcuts": "Meta+Shift+F Control+Shift+F" } : {})}
          onClick={() => onTool(tool === id ? undefined : id)}
        >
          {label}
        </Button>
      ))}
    </>
  );
}

function ToolPane({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <section className="ws-tool" aria-label={title}>
      <header className="ws-session__bar">
        <strong>{title}</strong>
        <span className="ws-grow" />
        <Button size="sm" variant="ghost" aria-label={`Close ${title}`} onClick={onClose}>
          Close
        </Button>
      </header>
      <div className="ws-tool__body">{children}</div>
    </section>
  );
}

// ---- preview and Design Mode ------------------------------------------------------------

type DesignPrompt = Extract<DesignModePromptResult, { ok: true }>;
/** Recognized coding-agent harnesses that may receive untrusted Design Mode prompts. */
const DESIGN_AGENT_HARNESSES = new Set([
  "claude",
  "claude-code",
  "codex",
  "gemini",
  "gemini-cli",
  "opencode",
  "pi",
  "acp",
]);

export function isDesignAgentHarness(harness: string | undefined): harness is string {
  return typeof harness === "string" && DESIGN_AGENT_HARNESSES.has(harness.trim().toLowerCase());
}

/** Who hears a Design Mode prompt: the agent in the tab on show (never a raw shell). */
export type DesignTarget =
  | { kind: "session"; id: string; title: string; harness: string }
  | { kind: "run"; id: string; title: string; running: boolean };

export function designTarget(
  content: PaneTab["content"] | undefined,
  from: {
    sessions: readonly Pick<DaemonPtySessionView, "id" | "title" | "harness">[];
    runs: readonly Pick<RunSummary, "id" | "title" | "state">[];
  },
): DesignTarget | undefined {
  if (content?.kind === "session") {
    const session = from.sessions.find((s) => s.id === content.sessionId);
    if (!session || !isDesignAgentHarness(session.harness)) return undefined;
    return { kind: "session", id: session.id, title: session.title, harness: session.harness };
  }
  if (content?.kind !== "chat" && content?.kind !== "diff") return undefined;
  const run = from.runs.find((r) => r.id === content.runId);
  return run && !isFinal(run.state)
    ? { kind: "run", id: run.id, title: run.title, running: run.state === "running" }
    : undefined;
}

/** A session takes a prompt of this length at most. */
const MAX_PROMPT = 16_384;

/** Sends a Design Mode prompt on. It throws what went wrong, for the preview to show. */
export async function sendDesignPrompt(input: {
  client: Pick<FactoryClient, "act">;
  host?: WorkspaceHost;
  target: DesignTarget | undefined;
  prompt: Pick<DesignPrompt, "markdown" | "guideAction">;
}): Promise<void> {
  const { client, host, target, prompt } = input;
  if (!target)
    throw new Error("No agent is on show. Open its session or run, or create a work item.");
  if (target.kind === "session" && !isDesignAgentHarness(target.harness)) {
    throw new Error("Design Mode prompts can only be sent to an agent session, not a shell.");
  }
  if (target.kind === "session" && !host) throw new Error("The session is on another computer.");
  const result =
    target.kind === "session"
      ? await sendFrame(host as WorkspaceHost, {
          kind: "queue_prompt",
          sessionId: target.id,
          prompt:
            prompt.markdown.length <= MAX_PROMPT ? prompt.markdown : prompt.guideAction.message,
        })
      : await client.act(target.id, {
          kind: "guide",
          text: prompt.guideAction.message,
          // An agent at work hears it when its turn ends
          ...(target.running ? { live: "next_turn" } : {}),
        });
  if (!result.ok) throw new Error(result.error);
}

/**
 * What a person pasted from the picker, as a Design Mode capture. The page it comes from isn't
 * trusted; the contract's own parser decides what passes.
 */
export function pastedElement(
  raw: string,
): { ok: true; value: DesignModeElementPayload } | { ok: false; error: string } {
  const read = parseDesignCapture(raw);
  if (!read.ok) return read;
  const { url, selector, tagName, textSnippet, rect, computedStyles } = read.value;
  const value = parseDesignModeElementPayload({
    url,
    selector,
    tagName,
    ...(textSnippet ? { textExcerpt: textSnippet } : {}),
    htmlSnippet: "<!-- The picker copies no HTML -->",
    computedStyles: computedStyles ?? {},
    boundingBox: rect,
  });
  return value
    ? { ok: true, value }
    : { ok: false, error: "Paste everything the picker copied: it says which page and element." };
}

function PreviewTool({
  client,
  host,
  run,
  target,
  onRun,
  onClose,
}: {
  client: FactoryClient;
  host?: WorkspaceHost;
  /** The run of the tab on show. */
  run?: RunSummary;
  target: DesignTarget | undefined;
  onRun: (id: string, title: string) => void;
  onClose: () => void;
}) {
  // The preview stays while the person goes to the session that should hear about it
  const [shown, setShown] = useState(run);
  const [targets, setTargets] = useState<PreviewTarget[]>([]);
  const [current, setCurrent] = useState<PreviewTarget>();
  const [problem, setProblem] = useState<string>();
  const [designing, setDesigning] = useState(false);
  const [selected, setSelected] = useState<DesignModeElementPayload | null>(null);
  const [annotations, setAnnotations] = useState<DesignAnnotation[]>([]);
  const runId = shown?.id;

  useEffect(() => {
    setTargets([]);
    setCurrent(undefined);
    if (!runId) return;
    let gone = false;
    void client.listPreviews(runId).then((result) => {
      if (gone) return;
      setProblem(result.ok ? undefined : result.error);
      if (!result.ok) return;
      const agents = result.value.previews.map(
        (p): PreviewTarget => ({
          kind: p.url.startsWith("https://") ? "review_preview" : "local_dev",
          url: p.url,
          label: `${p.stage.id}, port ${p.port}`,
        }),
      );
      setTargets(buildPreviewTargets(agents, result.value.reviews ?? [], Date.now()));
    });
    return () => {
      gone = true;
    };
  }, [client, runId]);

  const at = current ?? targets[0];
  const select = (element: DesignModeElementPayload | null) => {
    setSelected(element);
    setAnnotations([]);
  };
  return (
    <ToolPane title="Preview" onClose={onClose}>
      <p className="ws-tool__note" role="status">
        {target ? (
          <>
            Send to Agent goes to <strong>{target.title}</strong>
            {target.kind === "session" ? " as its next prompt." : " as guidance."}
          </>
        ) : (
          "No agent is on show: open its session or run to send it a prompt."
        )}{" "}
        {at && (
          <a href={at.url} target="_blank" rel="noopener noreferrer" className="ws-link">
            Open the page in a browser
          </a>
        )}{" "}
        {run && run.id !== runId && (
          <button type="button" className="ws-link" onClick={() => setShown(run)}>
            Show the previews of {run.title}
          </button>
        )}
      </p>
      {problem && (
        <p className="ws-problem" role="alert">
          The run's previews could not be read: {problem}
        </p>
      )}
      {designing && !selected && <PasteCapture onCapture={select} />}
      <BrowserPreviewPane
        key={runId}
        targets={targets}
        selectedElement={selected}
        annotations={annotations}
        onNavigate={setCurrent}
        onDesignModeChange={setDesigning}
        onSelectElement={select}
        onAnnotate={(a) => setAnnotations((all) => [...all, a])}
        onSendToAgent={(prompt) =>
          sendDesignPrompt({ client, target, prompt, ...(host ? { host } : {}) })
        }
        onCreateWorkItem={async (prompt) => {
          const repo = shown?.workItem.repo;
          const made = await client.createWorkItem({
            ...prompt.workItemRequest,
            ...(repo ? { repo } : {}),
          });
          if (!made.ok) throw new Error(made.error);
          onRun(made.value.runId, prompt.workItemRequest.title);
        }}
        {...(at && targets.some((t) => t.url === at.url)
          ? {
              // A run's preview refuses every frame (ADR-0020)
              renderViewport: () => (
                <EmptyState
                  bare
                  title="This preview opens on its own"
                  text="It is the sandbox's page and refuses to be shown inside another."
                  action={
                    <a href={at.url} target="_blank" rel="noopener noreferrer" className="ws-link">
                      Open the preview
                    </a>
                  }
                />
              ),
            }
          : {})}
      />
    </ToolPane>
  );
}

/** No page can be inspected from here yet, so its own console picks the element. */
function PasteCapture({ onCapture }: { onCapture: (element: DesignModeElementPayload) => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string>();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const read = pastedElement(text);
    if (read.ok) onCapture(read.value);
    else setError(read.error);
  };
  return (
    <form className="ws-tool__paste" onSubmit={submit}>
      <p className="sf-muted">
        Open the page in a browser, run the picker in its console and click an element. Then paste
        what it copied.
      </p>
      <textarea
        aria-label="Picker capture"
        rows={2}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError(undefined);
        }}
        spellCheck={false}
      />
      {error && (
        <p className="ws-problem" role="alert">
          {error}
        </p>
      )}
      <span>
        <Button
          size="sm"
          variant="secondary"
          type="button"
          onClick={() =>
            void navigator.clipboard.writeText(DESIGN_MODE_PICKER_SNIPPET).then(
              () => toast.success("Picker copied"),
              () => toast.error("The picker could not be copied"),
            )
          }
        >
          Copy picker
        </Button>{" "}
        <Button size="sm" variant="primary" type="submit" disabled={!text.trim()}>
          Use capture
        </Button>
      </span>
    </form>
  );
}

// ---- fleets -----------------------------------------------------------------------------

const PROFILE_OF: Partial<Record<FleetVariantPlan["harness"], LaunchProfile>> = {
  claude: "claude-code",
  codex: "codex",
  gemini: "gemini",
  opencode: "opencode",
};
const lastPart = (path: string) => path.split("/").findLast(Boolean);

/** The added repository a fleet names: by its path, or as owner/name when only one fits. */
function localRepo(repos: readonly RepoView[], named: string): RepoView | undefined {
  const exact = repos.find((r) => r.root === named);
  if (exact) return exact;
  const alike = repos.filter((r) => lastPart(r.root) === lastPart(named));
  return alike.length === 1 ? alike[0] : undefined;
}

export type FleetLaunch = { started: string[]; problems: string[]; note: string };

/**
 * Starts each of a fleet's agents: a governed run through the factory, or a Direct Local session
 * in a worktree of its own. When some started, what failed comes back beside them, so that nobody
 * launches the first ones twice. When none did, it throws.
 */
export async function launchFleet(input: {
  client: Pick<FactoryClient, "createWorkItem">;
  host?: WorkspaceHost;
  plan: FleetDispatchPlan;
}): Promise<FleetLaunch> {
  const { client, host, plan } = input;
  const local = plan.variants.filter((v) => v.mode === "local_byos");
  const governed = plan.variants.length > local.length;
  if (governed && !/^[^/\s]+\/[^/\s]+$/.test(plan.repo))
    throw new Error("A Governed Sandbox run needs the repository as owner/name.");
  const repo = local.length > 0 && host && localRepo(await host.repos.list(), plan.repo);
  if (local.length > 0) {
    if (!host) throw new Error("Direct Local agents start from the desktop app only.");
    if (!repo) throw new Error(`Add ${plan.repo} to the workspace first, or name its folder.`);
    if (!repo.directLocal) throw new Error(`Allow Direct Local for ${repo.root} first.`);
    const none = local.find((v) => !PROFILE_OF[v.harness]);
    if (none) throw new Error(`${none.label} can't run Direct Local from here.`);
  }

  const summary = (plan.prompt.split("\n").find((l) => l.trim()) ?? "Task").trim().slice(0, 120);
  const started: string[] = [];
  const problems: string[] = [];
  for (const variant of plan.variants) {
    // One open work item per title: each agent needs a title of its own
    const title = `${summary} (${variant.index + 1}: ${variant.label})`;
    const result =
      variant.mode === "local_byos"
        ? await startLocal(host as WorkspaceHost, (repo as RepoView).root, plan, variant, title)
        : await client
            .createWorkItem({
              title,
              body: plan.prompt,
              repo: plan.repo,
              labels: ["fleet"],
              params: { harness: variant.harness, model: variant.model },
            })
            .then((r) => (r.ok ? { ok: true as const, value: r.value.runId } : r));
    if (result.ok) started.push(result.value);
    else problems.push(`${variant.label}: ${result.error}`);
  }
  if (started.length === 0) throw new Error(problems.join(" "));
  return {
    started,
    problems,
    note: governed
      ? "Each run starts from the repository's default branch."
      : "Each CLI uses the model in its own settings.",
  };
}

async function startLocal(
  host: WorkspaceHost,
  repoRoot: string,
  plan: FleetDispatchPlan,
  variant: FleetVariantPlan,
  title: string,
): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
  const worktree = await createWorktree(host, {
    repoRoot,
    branch: variant.branch,
    baseRef: plan.baseBranch,
    copyCaches: plan.copyCaches,
    taskTitle: title,
  });
  if (!worktree.ok) return worktree;
  const session = await createSession(host, {
    profile: PROFILE_OF[variant.harness] as LaunchProfile,
    repoRoot,
    worktreePath: worktree.value.path,
    mode: "local_byos",
    title,
  });
  if (!session.ok) return session;
  const sent = await sendFrame(host, {
    kind: "queue_prompt",
    sessionId: session.value.id,
    prompt: plan.prompt,
  });
  return sent.ok
    ? { ok: true, value: session.value.id }
    : { ok: false, error: `it started without its prompt: ${sent.error}` };
}

const iso = (ms: number) => new Date(Number.isFinite(ms) ? ms : 0).toISOString();

/** A run as this app models it, in the contract's shape the fleet and vault panels read. */
export function contractRun(run: RunSummary): ContractRunSummary {
  const { passed, total, failing, advisoryFindings } = run.gates;
  const detail = [run.statusDetail, run.workItem.repo].filter(Boolean).join(" · ");
  const stage = run.stages.find((s) => s.state === "running" || s.state === "waiting")?.id;
  return {
    id: run.id,
    workItem: { id: run.workItem.id, title: run.title },
    workflow: run.template,
    status: run.state,
    ...(detail ? { detail } : {}),
    stages: run.stages,
    ...(stage ? { currentStage: stage } : {}),
    gates: {
      total,
      passed,
      failed: failing,
      advisory: advisoryFindings,
      inconclusive: 0,
      error: 0,
      waived: 0,
      pending: Math.max(0, total - passed - failing),
    },
    cost: { usd: run.costUsd },
    time: { activeMs: run.agentMinutes * 60_000, wallMs: run.wallMinutes * 60_000 },
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.childRunIds ? { childRunIds: run.childRunIds } : {}),
    createdAt: iso(run.startedAt),
    updatedAt: iso(run.updatedAt),
  };
}

const DAY_MS = 86_400_000;

export function AgentsTool({
  runs,
  sessions,
  selected,
  onOpenRun,
  onOpenSession,
  onCompare,
  onLaunch,
  onClose,
}: {
  runs: readonly RunSummary[];
  sessions: readonly DaemonPtySessionView[];
  selected: string | undefined;
  onOpenRun: (id: string, title: string) => void;
  onOpenSession: (session: DaemonPtySessionView) => void;
  onCompare: (left: string, right: string) => void;
  onLaunch: () => void;
  onClose: () => void;
}) {
  const recent = useMemo(
    () =>
      runs
        .filter((r) => !isFinal(r.state) || r.updatedAt > Date.now() - DAY_MS)
        .map((r) => contractRun(r)),
    [runs],
  );
  const pick = (node: CoordinatorTreeNode) => {
    const session = node.attachedSessions[0];
    if (node.runId) onOpenRun(node.runId, node.title);
    else if (session) onOpenSession(session);
  };
  return (
    <ToolPane title="Agents" onClose={onClose}>
      <p className="ws-tool__note sf-muted">Active runs, those of the last day, and sessions.</p>
      <CoordinatorDagView
        runs={recent}
        sessions={sessions}
        selectedNodeId={
          selected && sessions.some((s) => s.id === selected) ? `session:${selected}` : selected
        }
        onSelectNode={pick}
        onCompareNodes={(left, right) => {
          if (left.runId && right.runId) onCompare(left.runId, right.runId);
          else toast.error("Only two runs can be compared, not a terminal session");
        }}
        onOpenLauncher={onLaunch}
      />
    </ToolPane>
  );
}

// ---- the Session Vault ------------------------------------------------------------------

const VAULT_DELAY_MS = 250;

/** A live session as the vault lists it, found before anything is searched for. */
export const sessionHit = (s: DaemonPtySessionView): SessionVaultHit => ({
  id: s.id,
  source: "pty",
  sessionId: s.id,
  title: s.title || "Terminal",
  snippet: [s.status.replaceAll("_", " "), s.branch, s.worktreePath].filter(Boolean).join(" · "),
  repo: lastPart(s.repoRoot) ?? s.repoRoot,
  ...(s.harness ? { harness: s.harness } : {}),
  ...(s.runId ? { runId: s.runId } : {}),
  updatedAt: s.lastActivityAt,
});

/** Transcripts are searched by the daemon on this computer; they never leave it. */
export async function searchTranscripts(
  host: WorkspaceHost,
  q: string,
): Promise<{ ok: true; value: SessionVaultHit[] } | { ok: false; error: string }> {
  // The desktop app's bridge takes this call; desktop.ts doesn't list it yet
  const reply = await host.daemon
    .call({ op: "vault.search", q } as unknown as DaemonCall)
    .catch(() => ({ ok: false as const, error: "The desktop app did not answer" }));
  if (!reply.ok) return reply;
  const hits = (reply.value as { hits?: unknown } | undefined)?.hits;
  if (!Array.isArray(hits))
    return { ok: false, error: "The workspace daemon answered with something unexpected" };
  return {
    ok: true,
    value: hits.filter(
      (h: SessionVaultHit | null) =>
        !!h &&
        ["run", "pty", "context"].includes(h.source) &&
        [h.id, h.title, h.snippet, h.updatedAt].every((v) => typeof v === "string"),
    ),
  };
}

function VaultTool({
  client,
  host,
  runs,
  sessions,
  asks,
  onOpen,
  onClose,
}: {
  client: FactoryClient;
  host?: WorkspaceHost;
  runs: readonly RunSummary[];
  sessions: readonly DaemonPtySessionView[];
  /** Goes up each time the shortcut asks for the vault. */
  asks: number;
  onOpen: (hit: RankedVaultHit) => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{
    transcripts: SessionVaultHit[];
    context: ContextSearchHit[];
    problems: string[];
  }>({ transcripts: [], context: [], problems: [] });
  // biome-ignore lint/correctness/useExhaustiveDependencies: each ask moves the focus again
  useEffect(() => box.current?.querySelector("input")?.focus(), [asks]);

  useEffect(() => {
    const q = query.trim();
    let gone = false;
    const timer = setTimeout(async () => {
      const [transcripts, context] = await Promise.all([
        q && host?.kind === "desktop" ? searchTranscripts(host, q) : undefined,
        // Context records belong to a team
        client.viewer().mode === "team"
          ? client.searchContext({ limit: 50, ...(q ? { q } : {}) })
          : undefined,
      ]);
      if (gone) return;
      setFound({
        transcripts: transcripts?.ok ? transcripts.value : [],
        context: context?.ok ? context.value.hits : [],
        problems: [
          ...(transcripts && !transcripts.ok ? [`Terminals: ${transcripts.error}`] : []),
          ...(context && !context.ok ? [`Context: ${context.error}`] : []),
        ],
      });
    }, VAULT_DELAY_MS);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [client, host, query]);

  const contractRuns = useMemo(() => runs.map(contractRun), [runs]);
  const daemonHits = useMemo(
    () => [...sessions.map(sessionHit), ...found.transcripts],
    [sessions, found.transcripts],
  );
  return (
    <ToolPane title="Session Vault" onClose={onClose}>
      {!host && (
        <p className="ws-tool__note sf-muted">
          Terminal transcripts stay on the computer they ran on: search them in the desktop app.
        </p>
      )}
      {found.problems.map((problem) => (
        <p key={problem} className="ws-problem" role="status">
          {problem}
        </p>
      ))}
      {/* The panel keeps its query to itself; its search field's changes pass through here */}
      <div
        ref={box}
        onChange={(e) => {
          if (e.target instanceof HTMLInputElement) setQuery(e.target.value);
        }}
      >
        <SessionVaultPanel
          daemonHits={daemonHits}
          runs={contractRuns}
          contextHits={found.context}
          onSelectHit={onOpen}
        />
      </div>
    </ToolPane>
  );
}

// ---- skills, hooks and plugins ----------------------------------------------------------

const MAX_GUIDES = 50;

/** An agent's definition in `.factory/agents/`, with the description from its front matter. */
export function agentGuide(path: string, content: string, name?: string): SkillEntry {
  const [, head = "", body = content] =
    /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content) ?? [];
  const said = /^description:[ \t]*(\S.*)$/m.exec(head)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
  return {
    id: path,
    name: name ?? lastPart(path)?.replace(/\.md$/, "") ?? path,
    path: `.factory/${path}`,
    description: said ?? "No description",
    source: "factory_agents",
    previewMarkdown: body.trim().slice(0, 4000),
  };
}

/** The catalog's connectors this factory has a server for, and whether anyone connected them. */
export function connectorStatuses(
  servers: readonly { name: string; resource: string }[],
  connections: readonly { server: string; scope: "own" | "team"; connectedAt?: string }[],
): Partial<ConnectorStatusView>[] {
  return CONNECTOR_CATALOG.flatMap(({ id }) => {
    const server = servers.find(
      (s) =>
        s.name.toLowerCase() === id ||
        (URL.canParse(s.resource) && new URL(s.resource).hostname.split(".").includes(id)),
    );
    if (!server) return [];
    const made = connections.find((c) => c.server === server.name);
    return [
      made
        ? {
            id,
            status: "connected" as const,
            scope: made.scope,
            ...(made.connectedAt ? { connectedAt: made.connectedAt } : {}),
          }
        : { id, status: "needs_auth" as const },
    ];
  });
}

export function StudioTool({
  client,
  onConnect,
  onClose,
}: {
  client: FactoryClient;
  onConnect: () => void;
  onClose: () => void;
}) {
  const [guides, setGuides] = useState<SkillEntry[]>([]);
  const [connectors, setConnectors] = useState<Partial<ConnectorStatusView>[]>([]);
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    let gone = false;
    const load = async () => {
      const studio = client.configStudio;
      const tree = await studio?.tree();
      if (gone || !studio || !tree) return;
      if (!tree.ok) return setProblem(tree.error);
      const agents = tree.value.entries
        .filter((e) => e.category === "agents" && e.format === "markdown")
        .slice(0, MAX_GUIDES);
      const read = await Promise.all(agents.map((e) => studio.readFile(e.path)));
      if (gone) return;
      setGuides(
        read.flatMap((file, i) =>
          file.ok ? [agentGuide(file.value.path, file.value.content, agents[i]?.name)] : [],
        ),
      );
    };
    void load();
    void client.listConnections().then((result) => {
      if (!gone && result.ok)
        setConnectors(connectorStatuses(result.value.servers, result.value.connections));
    });
    return () => {
      gone = true;
    };
  }, [client]);
  return (
    <ToolPane title="Agent guides and connectors" onClose={onClose}>
      {problem && (
        <p className="ws-problem" role="status">
          {problem}
        </p>
      )}
      <p className="ws-tool__note sf-muted">
        This shows the agents in <code>.factory/agents/</code> and the factory's connections.
      </p>
      <SkillsHooksStudio
        key={guides.length}
        skills={guides}
        skillsTab={false}
        connectors={connectors}
        defaultTab="guides"
        onConnectConnector={onConnect}
      />
    </ToolPane>
  );
}

const toolCss = /* css */ `
.ws .ws-bar button[aria-pressed="true"] {
  background: var(--sf-neutral-bg);
  color: var(--sf-ink);
}
.ws-tool {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  background: var(--sf-surface);
}
.ws-tool__body {
  flex: 1;
  min-height: 0;
  padding: 10px;
  overflow: auto;
}
.ws-tool__note {
  margin: 0 0 10px;
  font-size: 13px;
}
.ws-tool__paste {
  display: grid;
  gap: 6px;
  margin-bottom: 10px;
  font-size: 13px;
}
.ws-tool__paste p {
  margin: 0;
}
.ws-tool__paste textarea {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--sf-border-strong);
  border-radius: var(--sf-radius-sm);
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-family: var(--sf-mono);
  font-size: 12px;
}
`;

// ---- quick open -------------------------------------------------------------------------

export function quickOpenGroups(input: {
  sessions: readonly { id: string; title: string; branch?: string }[];
  runs: readonly { id: string; title: string }[];
  run?: Pick<RunDetail, "id" | "files">;
}): CommandGroup[] {
  const { run } = input;
  const groups: CommandGroup[] = [
    {
      id: "files",
      label: "Files in this change",
      commands: (run?.files ?? []).map((f) => ({
        id: `file|${run?.id}|${f.path}`,
        label: f.path.split("/").at(-1) ?? f.path,
        hint: f.path,
        keywords: f.path,
      })),
    },
    {
      id: "sessions",
      label: "Sessions",
      commands: input.sessions.map((s) => ({
        id: `session|${s.id}`,
        label: s.title,
        ...(s.branch ? { hint: s.branch } : {}),
      })),
    },
    {
      id: "runs",
      label: "Active runs",
      commands: input.runs.flatMap((r) => [
        { id: `run|${r.id}`, label: r.title, hint: r.id },
        { id: `diff|${r.id}`, label: `Diff: ${r.title}`, hint: r.id },
      ]),
    },
  ];
  return groups.filter((g) => g.commands.length > 0);
}

type QuickOpenProps = {
  groups: CommandGroup[];
  runId?: string;
  onPick: (id: string) => void;
  onClose: () => void;
};

function QuickOpen(props: QuickOpenProps) {
  return props.runId ? (
    <QuickOpenInRun {...props} runId={props.runId} />
  ) : (
    <QuickOpenMenu {...props} />
  );
}

/** With a run on show, its files come first. */
function QuickOpenInRun({ runId, groups, ...rest }: QuickOpenProps & { runId: string }) {
  const { data } = useRun(runId);
  const files = data ? quickOpenGroups({ sessions: [], runs: [], run: data }) : [];
  return <QuickOpenMenu {...rest} groups={[...files, ...groups]} />;
}

function QuickOpenMenu({ groups, onPick, onClose }: Omit<QuickOpenProps, "runId">) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="sf-palette"
      aria-label="Open a file, session or run"
      onClose={onClose}
      onCancel={onClose}
    >
      <CommandMenu
        autoFocus
        groups={groups}
        placeholder="Open a file, session or run"
        onRun={(id) => {
          if (id !== "ask") onPick(id);
        }}
        onClose={onClose}
      />
    </dialog>
  );
}
