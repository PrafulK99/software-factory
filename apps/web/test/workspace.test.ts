import {
  type DaemonPtySessionView,
  type PtyServerFrame,
  parseDiffLineComments,
} from "@agentrail/contracts";
import fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DecideInput, FactoryClient, RunAction } from "../src/data/client.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import type { FleetDispatchPlan, FleetVariantPlan } from "../src/fleet/index.ts";
import { soloViewer } from "../src/model/access.ts";
import type { FileChange, RunDetail, RunSummary } from "../src/model/types.ts";
import { buildDesignModePrompt } from "../src/preview/index.ts";
import { navItems } from "../src/shell/nav.ts";
import {
  CodeDiffPane,
  Comparison,
  destinationFor,
  sendAnnotations,
} from "../src/workspace/CodeDiffPane.tsx";
import { chatTrail } from "../src/workspace/chat.ts";
import type { DaemonCall } from "../src/workspace/desktop.ts";
import {
  anchorOf,
  compareAttempts,
  type DiffAnnotationDraft,
  diffLinesOf,
  draftsAt,
  fileTree,
  highlight,
  interdiffStat,
  MAX_ANNOTATIONS,
  MAX_BODY,
  newSide,
  putDraft,
  sideBySide,
  toDiffLineComments,
  toGuidance,
  toPlanComments,
} from "../src/workspace/diff-model.ts";
import {
  createSession,
  demoHost,
  inputSender,
  listSessions,
  sendFrame,
  type WorkspaceHost,
} from "../src/workspace/host.ts";
import {
  activePane,
  activeTab,
  chatTab,
  closePane,
  closeTab,
  compareTab,
  composer,
  diffTab,
  emptyLayout,
  extractTab,
  findTab,
  focusNext,
  focusPane,
  type Layout,
  layoutFromRoutes,
  moveTab,
  openTab,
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
  syncText,
  tabFromSearch,
  tabRoute,
  toggledMode,
  unreadLabel,
} from "../src/workspace/model.ts";
import { ChatTrail, PromptBar } from "../src/workspace/TerminalPane.tsx";
import {
  createScreen,
  cssColor,
  findInRows,
  keyInput,
  pasteInput,
  rowText,
  runs,
} from "../src/workspace/terminal-screen.ts";
import {
  AgentsTool,
  agentGuide,
  connectorStatuses,
  contractRun,
  designTarget,
  launchFleet,
  PaneTree,
  pastedElement,
  quickOpenGroups,
  StudioTool,
  searchTranscripts,
  sendDesignPrompt,
  sessionHit,
  WorkspaceTools,
} from "../src/workspace/WorkspaceScreen.tsx";
import { WorktreeSidebar } from "../src/workspace/WorktreeSidebar.tsx";

const session = (over: Partial<DaemonPtySessionView> = {}): DaemonPtySessionView => ({
  id: "s1",
  title: "Fix the export",
  repoRoot: "/src/billing",
  worktreePath: "/src/billing",
  mode: "local_byos",
  status: "idle",
  unreadCount: 0,
  cols: 80,
  rows: 24,
  createdAt: "2026-11-24T15:00:00Z",
  lastActivityAt: "2026-11-24T15:00:00Z",
  queuedPrompts: 0,
  ...over,
});
const run = (over: Partial<RunSummary> = {}) =>
  ({
    id: "r_1",
    title: "Handle deleted customers",
    state: "running",
    workItem: { id: "w1", source: "cli", ref: "1", repo: "acme/billing" },
    gates: { passed: 2, total: 3, advisoryFindings: 0, failing: 1 },
    ...over,
  }) as RunSummary;
const tab = (id: string): PaneTab => sessionTab({ id, title: id });

/** What must hold for every layout, however it came about. */
function check(layout: Layout) {
  const all = panes(layout.root);
  const ids: string[] = [];
  const walk = (node: SplitNode) => {
    ids.push(node.id);
    if (node.type === "pane") return;
    expect(node.ratio).toBeGreaterThanOrEqual(0.1);
    expect(node.ratio).toBeLessThanOrEqual(0.9);
    walk(node.first);
    walk(node.second);
  };
  walk(layout.root);
  expect(new Set(ids).size).toBe(ids.length);
  expect(all.some((p) => p.id === layout.activePaneId)).toBe(true);
  const tabs = all.flatMap((p) => p.tabs.map((t) => t.id));
  expect(new Set(tabs).size).toBe(tabs.length);
  for (const pane of all)
    if (pane.tabs.length) expect(pane.tabs.some((t) => t.id === pane.activeTabId)).toBe(true);
}

describe("split panes", () => {
  it("splits, resizes and closes, and the sibling takes the room", () => {
    let layout = openTab(emptyLayout(), tab("a"));
    layout = splitPane(layout, "p1", "horizontal", tab("b"));
    expect(layout.root).toMatchObject({ type: "split", direction: "horizontal", ratio: 0.5 });
    expect(activePane(layout).tabs.map((t) => t.title)).toEqual(["b"]);

    layout = splitPane(layout, layout.activePaneId, "vertical");
    expect(panes(layout.root)).toHaveLength(3);
    layout = resizeSplit(layout, layout.root.id, 0.7);
    expect(layout.root).toMatchObject({ ratio: 0.7 });
    expect(resizeSplit(layout, layout.root.id, 5).root).toMatchObject({ ratio: 0.9 });
    expect(resizeSplit(layout, layout.root.id, Number.NaN)).toBe(layout);

    const closed = closePane(layout, layout.activePaneId);
    expect(panes(closed.root)).toHaveLength(2);
    expect(activeTab(activePane(closed))?.title).toBe("b");
    check(closed);
  });

  it("keeps the last pane and only empties it", () => {
    const layout = closePane(openTab(emptyLayout(), tab("a")), "p1");
    expect(panes(layout.root)).toEqual([{ type: "pane", id: "p1", tabs: [] }]);
  });

  it("moves the focus around the panes in reading order", () => {
    let layout = splitPane(emptyLayout(), "p1", "horizontal");
    const second = layout.activePaneId;
    layout = focusNext(layout);
    expect(layout.activePaneId).toBe("p1");
    expect(focusNext(layout, -1).activePaneId).toBe(second);
    expect(focusPane(layout, "nowhere")).toBe(layout);
  });

  it("opens a tab once and goes to it the next time", () => {
    let layout = openTab(openTab(emptyLayout(), tab("a")), tab("b"));
    layout = openTab(layout, tab("a"));
    expect(activePane(layout).tabs).toHaveLength(2);
    expect(activeTab(activePane(layout))?.title).toBe("a");
  });

  it("takes a tab out for a window of its own, closing a pane left empty", () => {
    let layout = openTab(openTab(emptyLayout(), tab("a")), tab("b"));
    layout = splitPane(layout, "p1", "vertical", tab("c"));
    const torn = extractTab(layout, "session-c");
    expect(torn.tab?.content).toEqual({ kind: "session", sessionId: "c", mode: "terminal" });
    expect(panes(torn.layout.root)).toHaveLength(1);
    expect(torn.layout.activePaneId).toBe("p1");

    const left = extractTab(torn.layout, "session-b").layout;
    expect(activeTab(activePane(left))?.title).toBe("a");
    expect(extractTab(left, "session-none")).toEqual({ layout: left });
  });

  it("drags tabs between panes and within one", () => {
    let layout = openTab(openTab(emptyLayout(), tab("a")), tab("b"));
    layout = moveTab(layout, "session-b", "p1", 0);
    expect(activePane(layout).tabs.map((t) => t.title)).toEqual(["b", "a"]);
    layout = splitPane(layout, "p1", "horizontal", tab("c"));
    const right = layout.activePaneId;
    layout = moveTab(layout, "session-a", right, 0);
    expect(findTab(layout, "session-a")?.pane.tabs.map((t) => t.title)).toEqual(["a", "c"]);
    check(layout);
  });

  it("stays a valid tree under any sequence of operations", () => {
    const step = fc.record({
      op: fc.constantFrom("split", "close", "open", "closeTab", "move", "resize", "next", "mode"),
      n: fc.nat(40),
      m: fc.nat(40),
    });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
        let layout = emptyLayout();
        for (const { op, n, m } of steps) {
          const all = panes(layout.root);
          const pane = (all[n % all.length] ?? all[0]) as { id: string };
          const id = `session-t${m % 8}`;
          if (op === "split")
            layout = splitPane(layout, pane.id, n % 2 ? "horizontal" : "vertical");
          else if (op === "close") layout = closePane(layout, pane.id);
          else if (op === "open") layout = openTab(layout, tab(`t${m % 8}`), pane.id);
          else if (op === "closeTab") layout = closeTab(layout, id);
          else if (op === "move") layout = moveTab(layout, id, pane.id, m % 3);
          else if (op === "resize") layout = resizeSplit(layout, layout.root.id, m / 20);
          else if (op === "next") layout = focusNext(layout);
          else layout = setMode(layout, id, "chat");
          check(layout);
        }
        check(parseLayout(JSON.parse(JSON.stringify(layout))));
      }),
      { numRuns: 150 },
    );
  });

  it("restores a saved layout and refuses a broken one", () => {
    let layout = openTab(emptyLayout(), diffTab(run()));
    layout = splitPane(layout, "p1", "horizontal", chatTab(run()));
    const restored = parseLayout(JSON.parse(JSON.stringify(layout)));
    expect(panes(restored.root).map((p) => p.tabs)).toEqual(panes(layout.root).map((p) => p.tabs));
    expect(activeTab(activePane(restored))?.content.kind).toBe("chat");
    for (const bad of [null, 4, {}, { root: { type: "split", ratio: 0.5 } }, { root: [] }])
      expect(parseLayout(bad)).toEqual(emptyLayout());
    fc.assert(
      fc.property(fc.jsonValue(), (value) => check(parseLayout({ root: value }))),
      { numRuns: 100 },
    );
  });
});

describe("tabs and links", () => {
  it("gives each tab a page that opens the same tab", () => {
    const tabs = [
      sessionTab({ id: "s1", title: "Terminal" }, "split"),
      chatTab({ id: "r_1", title: "r_1" }),
      diffTab({ id: "r_1", title: "r_1" }),
      compareTab("r_1", "r_2"),
    ];
    for (const one of tabs) {
      const url = new URL(tabRoute(one), "http://127.0.0.1");
      expect(url.pathname).toBe("/workspace");
      const search = parseSearch(Object.fromEntries(url.searchParams));
      expect(tabFromSearch(search)).toEqual(one);
    }
    expect(tabFromSearch({})).toBeUndefined();
    expect(parseSearch({ session: "../x", run: 4, view: "diff" })).toEqual({});
  });

  it("rebuilds a window's tabs from the routes the desktop app kept", () => {
    const layout = layoutFromRoutes(
      [
        { id: "diff-r_1", title: "Export", route: "/workspace?run=r_1&view=diff" },
        { id: "session-s1", title: "Shell", route: "/workspace?session=s1" },
        { id: "x", title: "Elsewhere", route: "/runs/r_1" },
      ],
      "diff-r_1",
    );
    expect(activePane(layout).tabs.map((t) => t.title)).toEqual(["Export", "Shell"]);
    expect(activeTab(activePane(layout))?.title).toBe("Export");
  });

  it("switches a session between its chat and its terminal", () => {
    const layout = setMode(openTab(emptyLayout(), tab("a")), "session-a", "split");
    expect(activeTab(activePane(layout))?.content).toMatchObject({ mode: "split" });
    expect(toggledMode("terminal")).toBe("chat");
    expect(toggledMode("chat")).toBe("terminal");
    expect(toggledMode("split")).toBe("terminal");
  });
});

describe("prompts for a session", () => {
  it("sends to an idle agent and queues for a busy one", () => {
    expect(composer(session({ harness: "codex" }))).toMatchObject({ action: "send" });
    expect(composer(session({ status: "running" }))).toMatchObject({
      action: "queue",
      button: "Queue",
    });
    expect(composer(session({ status: "running", queuedPrompts: 2 })).hint).toContain("2 queued");
    expect(composer(session({ status: "waiting_input" })).hint).toContain("question");
    expect(composer(session({ status: "exited" })).action).toBe("none");
  });

  it("counts unread output, up to a point", () => {
    expect([0, 7, 250].map(unreadLabel)).toEqual([undefined, "7", "99+"]);
  });

  it("shows the queue in the prompt bar", () => {
    const html = renderToStaticMarkup(
      createElement(PromptBar, {
        session: session({ status: "running", queuedPrompts: 1, harness: "codex" }),
        onSend: async () => true,
      }),
    );
    expect(html).toContain("1 queued");
    expect(html).toContain("Queue");
  });
});

describe("worktrees and runs by repository", () => {
  const worktree = (path: string, over = {}) => ({
    path,
    branch: path.split("/").at(-1) as string,
    main: false,
    prunable: false,
    stale: false,
    sizeBytes: 0,
    ...over,
  });
  const status = (over = {}) => ({
    branch: "x",
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ...over,
  });
  const groups = repoGroups({
    repos: [{ root: "/src/billing", directLocal: true }],
    worktrees: new Map([
      [
        "/src/billing",
        [
          worktree("/wt/run", { activeRunId: "r_1" }),
          worktree("/wt/dirty"),
          worktree("/wt/ahead"),
          worktree("/wt/clean"),
          worktree("/src/billing", { main: true, branch: "main" }),
        ],
      ],
    ]),
    statuses: new Map([
      ["/wt/dirty", status({ staged: 1, unstaged: 2, untracked: 1 })],
      ["/wt/ahead", status({ ahead: 2, behind: 1 })],
      ["/wt/clean", status()],
    ]),
    sessions: [session()],
    runs: [
      run(),
      run({ id: "r_2", title: "Same repository" }),
      run({ id: "r_3", workItem: { id: "w", source: "cli", ref: "2", repo: "other/billing" } }),
      run({ id: "r_4", state: "succeeded" }),
    ],
  });

  it("groups them without mixing up repositories of the same name", () => {
    expect(groups.map((g) => [g.key, g.runs.map((r) => r.id)])).toEqual([
      ["/src/billing", ["r_2"]],
      ["other/billing", ["r_3"]],
    ]);
    expect(groups[0]?.worktrees[0]?.name).toBe("main");
  });

  it("says where each one runs and whether it can be pruned", () => {
    const row = (name: string) => groups[0]?.worktrees.find((w) => w.name === name);
    expect(row("main")).toMatchObject({ mode: "local_byos", keep: "This is the main checkout" });
    expect(row("run")).toMatchObject({ mode: "sandbox", keep: "A run is using it" });
    expect(row("dirty")).toMatchObject({ changes: 4, keep: "It has uncommitted changes" });
    expect(row("ahead")?.keep).toContain("not pushed");
    expect(row("clean")?.keep).toBeUndefined();
    expect(syncText(row("ahead")?.status)).toBe("↑2 ↓1");
  });

  it("renders the sidebar, with the modes named in full", () => {
    const local = {
      onAddRepo() {},
      onAllowDirectLocal() {},
      onCreateWorktree: async () => ({ ok: true as const }),
      onRemoveWorktree: async () => ({ ok: true as const }),
      onLaunch: async () => ({ ok: true as const }),
      onOpenSession() {},
    };
    const html = renderToStaticMarkup(
      createElement(WorktreeSidebar, { groups, local, onOpenRun() {} }),
    );
    for (const text of [
      "Governed Sandbox",
      "Direct Local",
      "+ New Worktree",
      "1 staged · 2 unstaged · 1 new",
      "1 of 3 checks failing",
      "Prune",
    ])
      expect(html).toContain(text);

    const browser = renderToStaticMarkup(
      createElement(WorktreeSidebar, { groups: [], onOpenRun() {} }),
    );
    expect(browser).toContain("need the desktop app");
    expect(browser).not.toContain("Add repository");
  });
});

describe("terminal screen", () => {
  const draw = (data: string, size = { cols: 20, rows: 4 }) => {
    const screen = createScreen(size);
    screen.write(data);
    return screen;
  };
  const text = (screen: ReturnType<typeof createScreen>) => screen.rows().map(rowText);

  it("writes, wraps, and keeps what scrolls off", () => {
    expect(text(draw("one\r\ntwo\r\n", { cols: 10, rows: 3 }))).toEqual(["one", "two", ""]);
    expect(text(draw("abcdefghij", { cols: 4, rows: 2 }))).toEqual(["abcd", "efgh", "ij"]);
    const screen = createScreen({ cols: 10, rows: 2 }, { scrollback: 2 });
    for (let i = 0; i < 6; i++) screen.write(`${i}\r\n`);
    expect(text(screen)).toEqual(["3", "4", "5", ""]);
    expect(screen.lineCount).toBe(7);
    expect(screen.textFrom(5)).toBe("5\n");
  });

  it("moves, erases and redraws in place, as progress lines do", () => {
    expect(text(draw("10%\r20%\r30%"))[0]).toBe("30%");
    expect(text(draw("hello\u001b[3D\u001b[K!"))[0]).toBe("he!");
    expect(text(draw("a\r\nb\u001b[1;1H\u001b[2JX"))).toEqual(["X", "", "", ""]);
    expect(text(draw("abcdef\u001b[3G\u001b[2P"))[0]).toBe("abef");
    expect(text(draw("abc\u001b[1G\u001b[2@"))[0]).toBe("  abc");
  });

  it("scrolls only inside a program's region", () => {
    const screen = draw("a\r\nb\r\nc\r\nd\u001b[2;3r\u001b[3;1H\n");
    expect(text(screen)).toEqual(["a", "c", "", "d"]);
  });

  it("gives a full-screen program its own screen and then restores the old one", () => {
    const screen = draw("$ edit\r\n");
    screen.write("\u001b[?1049h\u001b[HEDITOR");
    expect(screen.fullScreen).toBe(true);
    expect(text(screen)[0]).toBe("EDITOR");
    screen.write("\u001b[?1049l");
    expect(text(screen)[0]).toBe("$ edit");
  });

  it("reads colors and joins cells that look the same", () => {
    const [row] = draw("\u001b[1;31mred\u001b[0m \u001b[38;5;208mo\u001b[38;2;1;2;3mx").rows();
    expect(runs(row as NonNullable<typeof row>).slice(0, 4)).toEqual([
      { text: "red", style: { bold: true, fg: 1 } },
      { text: " ", style: {} },
      { text: "o", style: { fg: 208 } },
      { text: "x", style: { fg: "#010203" } },
    ]);
    expect([1, 16, 208, 255].map(cssColor)).toEqual([
      "var(--ws-ansi-1)",
      "rgb(0 0 0)",
      "rgb(255 135 0)",
      "rgb(238 238 238)",
    ]);
  });

  it("answers where the cursor is, and takes no orders from titles or clipboard codes", () => {
    const replies: string[] = [];
    const screen = createScreen({ cols: 20, rows: 4 }, { onReply: (d) => replies.push(d) });
    screen.write("ab\u001b[6n\u001b]52;c;c2VjcmV0\u0007\u001b]0;title\u001b\\cd");
    expect(replies).toEqual(["\u001b[1;3R"]);
    expect(text(screen)[0]).toBe("abcd");
  });

  it("gives the same screen however the output is cut up, and never throws", () => {
    const piece = fc.constantFrom(
      ..."ab 漢😀é\r\n\t\b".split(""),
      "\u001b[",
      "\u001b[31m",
      "\u001b[2;5H",
      "\u001b[J",
      "\u001b[2K",
      "\u001b[3L",
      "\u001b[2M",
      "\u001b[2;3r",
      "\u001b[?1049h",
      "\u001b[?1049l",
      "\u001bM",
      "\u001b]0;t\u0007",
      "\u001b7",
      "\u001b8",
      "漢字",
      "😀",
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 60 }), fc.nat(5), (pieces, cut) => {
        const all = pieces.join("");
        const whole = draw(all, { cols: 7, rows: 4 });
        const parts = createScreen({ cols: 7, rows: 4 });
        const step = cut + 1;
        for (let i = 0; i < all.length; i += step) parts.write(all.slice(i, i + step));
        expect(text(parts)).toEqual(text(whole));
        parts.resize({ cols: 3, rows: 2 });
        parts.write(all);
        for (const row of parts.rows().slice(-2))
          expect(row.cells.length).toBeGreaterThanOrEqual(3);
        parts.write("\u001b[2J");
        for (const row of parts.rows().slice(-2)) expect(row.cells.length).toBe(3);
      }),
      { numRuns: 200 },
    );
  });

  it("finds text, whatever its case", () => {
    const { rows } = draw("Error: x\r\nno error");
    expect(findInRows(rows(), "ERROR")).toEqual([
      { row: 0, col: 0, length: 5 },
      { row: 1, col: 3, length: 5 },
    ]);
    expect(findInRows(rows(), "")).toEqual([]);
  });

  it("turns keys into what programs expect and leaves app shortcuts alone", () => {
    const key = (name: string, over = {}) => ({
      key: name,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      ...over,
    });
    expect(keyInput(key("c", { ctrlKey: true }), false)).toBe("\u0003");
    expect(keyInput(key("ArrowUp"), false)).toBe("\u001b[A");
    expect(keyInput(key("ArrowUp"), true)).toBe("\u001bOA");
    expect(keyInput(key("Tab", { shiftKey: true }), false)).toBe("\u001b[Z");
    expect(keyInput(key("c", { metaKey: true }), false)).toBeUndefined();
    expect(keyInput(key("a"), false)).toBeUndefined();
  });

  it("keeps a paste from ending early and running as typed commands", () => {
    expect(pasteInput("a\r\nb", false)).toBe("a\rb");
    const hostile = pasteInput("x\u001b[201~\nrm -rf /\n", true);
    expect(hostile.indexOf("\u001b[201~")).toBe(hostile.length - 6);
  });
});

describe("a session as a conversation", () => {
  it("puts each prompt between the output before and after it", () => {
    const trail = chatTrail();
    trail.write("\u001b[32mReady\u001b[0m\r\n");
    trail.prompt("Add a test");
    trail.write("Working…\rDone.    \r\n");
    trail.prompt("Run it");
    expect(trail.entries().map((e) => [e.from, e.text])).toEqual([
      ["program", "Ready"],
      ["you", "Add a test"],
      ["program", "Done."],
      ["you", "Run it"],
    ]);
  });

  it("draws old output at the size it was printed for", () => {
    const trail = chatTrail({ cols: 10, rows: 5 });
    // A shell fills the line to find out where it ends, then takes the marker back.
    trail.replay(`%${" ".repeat(19)}\r \r$ ls`, { cols: 20, rows: 5 });
    expect(trail.entries().map((e) => e.text)).toEqual(["$ ls"]);
  });

  it("keeps the ends of long lines when the pane narrows, until the program rewrites them", () => {
    const screen = createScreen({ cols: 12, rows: 4 });
    screen.write("a long line\r\n$ sleep 30");
    screen.resize({ cols: 6, rows: 4 });
    expect(screen.rows().slice(0, 2).map(rowText)).toEqual(["a long line", "$ sleep 30"]);
    screen.write("\r\u001b[K$ ls");
    screen.resize({ cols: 12, rows: 4 });
    expect(screen.rows().slice(0, 2).map(rowText)).toEqual(["a long line", "$ ls"]);
  });

  it("says so when a program has the whole screen", () => {
    const trail = chatTrail();
    trail.write("\u001b[?1049hEDITOR");
    expect(trail.fullScreen).toBe(true);
    const html = renderToStaticMarkup(
      createElement(ChatTrail, { entries: [], fullScreen: true, onTerminal() {} }),
    );
    expect(html).toContain("full-screen interface");
  });
});

describe("the workspace host", () => {
  it("sends typed text in order, one request at a time", async () => {
    const sent: string[] = [];
    let open = 0;
    const host = {
      kind: "desktop",
      daemon: {
        async call(call: DaemonCall) {
          expect(++open).toBe(1);
          await new Promise((resolve) => setTimeout(resolve, 2));
          open--;
          if (call.op === "sessions.frame" && call.frame.kind === "input")
            sent.push(call.frame.data);
          return { ok: true, value: {} };
        },
      },
    } as unknown as WorkspaceHost;
    await new Promise<void>((resolve) => {
      const type = inputSender(host, "s1", () => {
        if (sent.join("") === "git status\r") resolve();
      });
      for (const ch of "git status\r") type(ch);
    });
    expect(sent).toEqual(["g", "it status\r"]);
  });

  it("plays a made-up session in the demo and says nothing runs", async () => {
    const host = demoHost(() => 0);
    const made = await createSession(host, {
      profile: "shell",
      mode: "local_byos",
      repoRoot: "/demo/acme/billing",
    });
    if (!made.ok) throw new Error(made.error);
    const frames: PtyServerFrame[] = [];
    const stop = host.daemon.stream(made.value.id, { onFrame: (f) => frames.push(f) });
    await Promise.resolve();
    expect(frames[0]).toMatchObject({ kind: "snapshot" });
    await sendFrame(host, { kind: "input", sessionId: made.value.id, data: "ls\r" });
    stop();
    const output = frames.map((f) => ("data" in f ? f.data : "")).join("");
    expect(output).toContain("nothing here is running");
    expect(output).toContain("The demo runs no commands.");
    const listed = await listSessions(host);
    expect(listed.ok && listed.value.length).toBe(3);
  });
});

const DIFF = [
  "diff --git a/src/export.ts b/src/export.ts",
  "--- a/src/export.ts",
  "+++ b/src/export.ts",
  "@@ -10,4 +10,5 @@ export function rows() {",
  " const all = load();",
  "-return all.map(toRow);",
  "+const known = all.filter(Boolean);",
  "+return known.map(toRow);",
  "--- not a header, a removed line",
  " }",
  "\\ No newline at end of file",
  "",
].join("\n");
const HASH = `sha256:${"a".repeat(64)}`;
const draft = (over: Partial<DiffAnnotationDraft> = {}): DiffAnnotationDraft => ({
  id: "d1",
  path: "src/export.ts",
  side: "new",
  line: 11,
  body: "Say why a row can be missing.",
  snippet: "const known = all.filter(Boolean);",
  artifactHash: HASH,
  ...over,
});

describe("diff lines", () => {
  it("numbers both sides and leaves headers and notes out", () => {
    const lines = diffLinesOf(DIFF);
    expect(lines.map((l) => [l.kind, l.old, l.new])).toEqual([
      ["hunk", undefined, undefined],
      ["ctx", 10, 10],
      ["del", 11, undefined],
      ["add", undefined, 11],
      ["add", undefined, 12],
      ["del", 12, undefined],
      ["ctx", 13, 13],
    ]);
    expect(lines[5]?.text).toBe("-- not a header, a removed line");
    expect(lines.map(anchorOf)[2]).toEqual({ side: "old", line: 11 });
    expect(newSide(lines).map((l) => l.kind)).not.toContain("del");
  });

  it("puts a removed line beside what replaced it", () => {
    const rows = sideBySide(diffLinesOf(DIFF));
    expect(rows.map((r) => [r.hunk ? "@" : (r.left?.old ?? "-"), r.right?.new ?? "-"])).toEqual([
      ["@", "-"],
      [10, 10],
      [11, 11],
      ["-", 12],
      [12, "-"],
      [13, 13],
    ]);
  });

  it("colors code without changing it", () => {
    fc.assert(
      fc.property(fc.string(), (line) => {
        expect(
          highlight(line)
            .map((t) => t.text)
            .join(""),
        ).toBe(line);
      }),
    );
    expect(highlight('const x = "a"; // b').filter((t) => t.kind !== "text")).toEqual([
      { kind: "keyword", text: "const" },
      { kind: "string", text: '"a"' },
      { kind: "comment", text: "// b" },
    ]);
  });

  it("shows files as a tree with lone folders joined", () => {
    const file = (path: string) => ({ path, added: 1, removed: 0 }) as FileChange;
    const tree = fileTree(["src/data/a.ts", "src/data/sub/b.ts", "README.md"].map(file));
    expect(tree.map((n) => n.label)).toEqual(["src/data", "README.md"]);
    expect(tree[0]?.children?.map((n) => n.id)).toEqual(["src/data/sub/", "src/data/a.ts"]);
  });
});

describe("annotations on a diff", () => {
  it("adds, edits and removes drafts, and finds them by line", () => {
    let drafts = putDraft([], draft());
    drafts = putDraft(drafts, draft({ id: "d2", side: "old", body: " Why remove this? " }));
    drafts = putDraft(drafts, draft({ body: "Edited" }));
    expect(drafts.map((d) => d.body)).toEqual(["Edited", "Why remove this?"]);
    expect(draftsAt(drafts, "src/export.ts", { side: "old", line: 11 })).toHaveLength(1);
    expect(putDraft(drafts, draft({ body: "  " })).map((d) => d.id)).toEqual(["d2"]);
    const range = [draft({ endLine: 14 })];
    expect(draftsAt(range, "src/export.ts", { side: "new", line: 14 })).toHaveLength(1);
  });

  it("serializes a batch the contract's parser accepts", () => {
    const result = toDiffLineComments([
      draft(),
      draft({ id: "d2", side: "old", line: 12, endLine: 13 }),
      draft({ id: "d3", body: "  " }),
      draft({ id: "d4", artifactHash: "demo-version" }),
    ]);
    if (!result.ok) throw new Error(result.error);
    expect(parseDiffLineComments(JSON.parse(JSON.stringify(result.comments)))).toEqual([
      {
        path: "src/export.ts",
        side: "new",
        line: 11,
        body: "Say why a row can be missing.",
        artifactHash: HASH,
      },
      {
        path: "src/export.ts",
        side: "old",
        line: 12,
        endLine: 13,
        body: "Say why a row can be missing.",
        artifactHash: HASH,
      },
      { path: "src/export.ts", side: "new", line: 11, body: "Say why a row can be missing." },
    ]);
  });

  it("never gives a batch the parser refuses, for any drafts", () => {
    const any = fc.record({
      id: fc.uuid(),
      path: fc.oneof(fc.string(), fc.constantFrom("a.ts", "../x", "/etc/passwd", "a\\b")),
      side: fc.constantFrom("old" as const, "new" as const),
      line: fc.integer({ min: -2, max: 50 }),
      endLine: fc.option(fc.integer({ min: -2, max: 60 }), { nil: undefined }),
      body: fc.string(),
    });
    fc.assert(
      fc.property(fc.array(any, { maxLength: 6 }), (drafts) => {
        const result = toDiffLineComments(drafts);
        if (result.ok) expect(parseDiffLineComments(result.comments)).toBeDefined();
        else expect(result.error).not.toBe("");
      }),
      { numRuns: 300 },
    );
  });

  it("says which comment is wrong, and how many are too many", () => {
    expect(toDiffLineComments([draft({ body: "x".repeat(MAX_BODY + 1) })])).toMatchObject({
      error: expect.stringContaining("src/export.ts:11 is longer"),
    });
    const many = Array.from({ length: MAX_ANNOTATIONS + 1 }, (_, i) => draft({ id: `d${i}` }));
    expect(toDiffLineComments(many).ok).toBe(false);
  });

  it("keeps the side and the range in the forms that carry only text", () => {
    const drafts = [draft(), draft({ id: "d2", side: "old", line: 12, endLine: 13, body: "a\nb" })];
    const result = toDiffLineComments(drafts);
    if (!result.ok) throw new Error(result.error);
    expect(toPlanComments(result.comments)).toEqual([
      { path: "src/export.ts", line: 11, text: "Say why a row can be missing." },
      { path: "src/export.ts", line: 12, text: "src/export.ts:12-13 (removed): a\nb" },
    ]);
    const text = toGuidance(result.comments, drafts);
    expect(text).toContain("src/export.ts:11 `const known = all.filter(Boolean);`");
    expect(text).toContain("src/export.ts:12-13 (removed)");
  });
});

const detail = (over: Partial<RunDetail> = {}) =>
  ({
    ...run(),
    requesterId: "u_req",
    files: [{ path: "src/export.ts", added: 2, removed: 2, diff: DIFF }],
    artifact: { type: "git/change", hash: HASH, version: 1 },
    costUsd: 1.5,
    ...over,
  }) as RunDetail;

describe("where annotations go", () => {
  const actions = (...kinds: string[]) => new Set(kinds) as never;
  const open = {
    approvalId: "ap1",
    status: "open",
    bindsTo: [{ name: "change", hash: HASH }],
    viewer: { canDecide: true },
  };
  const approvalViews = [open] as unknown as RunDetail["approvalViews"];

  it("asks for changes while an approval is open, else tells the session or the run", () => {
    const caps = { decide: true, actions: actions("guide") };
    const s = session({ runId: "r_1" });
    expect(destinationFor(detail({ approvalViews }), caps, s).kind).toBe("request_changes");
    expect(destinationFor(detail(), caps, s).kind).toBe("session");
    expect(destinationFor(detail(), caps, session({ status: "exited" })).kind).toBe("guide");
    expect(destinationFor(detail(), { decide: false, actions: actions() }).kind).toBe("none");
  });

  it("sends the batch bound to the version that was read", async () => {
    const decided: DecideInput[] = [];
    const acted: RunAction[] = [];
    const client = {
      decide: async (input: DecideInput) => {
        decided.push(input);
        return { ok: true as const, value: undefined };
      },
      act: async (_run: string, action: RunAction) => {
        acted.push(action);
        return { ok: true as const, value: undefined };
      },
    };
    const target = detail({ approvalViews });
    const base = { client, run: target, drafts: [draft()] };
    await sendAnnotations({ ...base, to: { kind: "request_changes", hint: "" } });
    expect(decided).toEqual([
      {
        runId: "r_1",
        decision: "request_changes",
        artifactHash: HASH,
        reason: "Changes requested in a comment on the diff.",
        comments: [{ path: "src/export.ts", line: 11, text: "Say why a row can be missing." }],
        approvalId: "ap1",
        bindsTo: [{ name: "change", hash: HASH }],
      },
    ]);
    await sendAnnotations({ ...base, to: { kind: "guide", hint: "" } });
    expect(acted[0]).toMatchObject({ kind: "guide", text: expect.stringContaining(":11") });
    expect(
      (await sendAnnotations({ ...base, drafts: [], to: { kind: "guide", hint: "" } })).ok,
    ).toBe(false);
  });

  it("queues the batch for the agent in a session", async () => {
    const calls: DaemonCall[] = [];
    const host = {
      kind: "desktop",
      daemon: {
        call: async (call: DaemonCall) => {
          calls.push(call);
          return { ok: true, value: {} };
        },
      },
    } as unknown as WorkspaceHost;
    const result = await sendAnnotations({
      client: {} as never,
      host,
      run: detail(),
      drafts: [draft()],
      to: { kind: "session", session: session(), hint: "" },
    });
    expect(result.ok).toBe(true);
    expect(calls[0]).toMatchObject({
      op: "sessions.frame",
      frame: { kind: "queue_prompt", sessionId: "s1" },
    });
  });
});

describe("the code and diff pane", () => {
  const render = (over: Partial<Parameters<typeof CodeDiffPane>[0]> = {}) => {
    const client = {
      source: "fixtures",
      capabilities: { decide: true, actions: new Set(["guide"]) },
      viewer: () => soloViewer("u_req"),
      me: () => ({ id: "u_req" }),
    };
    return renderToStaticMarkup(
      createElement(
        FactoryProvider,
        { client } as unknown as Parameters<typeof FactoryProvider>[0],
        createElement(CodeDiffPane, { run: detail(), drafts: [], onDrafts() {}, ...over }),
      ),
    );
  };

  it("offers a comment on every line and counts what waits", () => {
    const html = render();
    expect(html).toContain('aria-label="Comment on removed line 11"');
    expect(html).toContain('aria-label="Comment on line 12"');
    expect(html).not.toContain("to Agent");
    const two = render({ drafts: [draft(), draft({ id: "d2", line: 12 })] });
    expect(two).toContain("Send 2 annotations to Agent");
    expect(two).toContain("Say why a row can be missing.");
    expect(render({ drafts: [draft()] })).toContain("Send 1 annotation to Agent");
  });

  it("warns when a comment was written on an earlier version", () => {
    const html = render({ drafts: [draft({ artifactHash: `sha256:${"b".repeat(64)}` })] });
    expect(html).toContain("earlier version");
  });

  it("shows the other views, and says when the server sent no lines", () => {
    expect(render({ initialView: "side" })).toContain('data-view="side"');
    expect(render({ initialView: "code" })).toContain("Read-only");
    expect(render({ initialView: "interdiff" })).toContain("Nothing to compare with");
    const run = detail({ files: [{ path: "a.ts", added: 3, removed: 1 } as FileChange] });
    expect(render({ run })).toContain("without their lines");
  });
});

describe("two attempts side by side", () => {
  const file = (path: string, diff?: string, added = 1) =>
    ({ path, added, removed: 0, ...(diff === undefined ? {} : { diff }) }) as FileChange;

  it("tells same, different and one-sided files apart", () => {
    const { files, counts } = compareAttempts(
      [
        file("same.ts", "@@ -1,1 +1,2 @@\n a\n+b"),
        file("x.ts", "@@ -1 +1 @@\n+one"),
        file("l.ts", ""),
      ],
      [
        // The same edit further down
        file("same.ts", "@@ -9,1 +9,2 @@\n z\n+b"),
        file("x.ts", "@@ -1 +1 @@\n+one\n+two"),
        file("r.ts", ""),
      ],
    );
    expect(files.map((f) => [f.path, f.verdict])).toEqual([
      ["l.ts", "left-only"],
      ["r.ts", "right-only"],
      ["same.ts", "same"],
      ["x.ts", "different"],
    ]);
    expect(counts).toEqual({ same: 1, different: 1, "left-only": 1, "right-only": 1, unknown: 0 });
    expect(interdiffStat(files[3]?.interdiff ?? [])).toEqual({ added: 1, removed: 0 });
  });

  it("claims nothing about lines the server did not send", () => {
    const verdict = (a: number, b: number) =>
      compareAttempts([file("a", undefined, a)], [file("a", undefined, b)]).files[0]?.verdict;
    expect(verdict(3, 3)).toBe("unknown");
    expect(verdict(3, 4)).toBe("different");
  });

  it("renders both attempts with their numbers", () => {
    const html = renderToStaticMarkup(
      createElement(Comparison, {
        left: detail({ title: "First try" }),
        right: detail({ id: "r_2", title: "Second try", files: [file("b.ts", "@@ -1 +1 @@\n+b")] }),
      }),
    );
    for (const text of ["First try", "Second try", "Only in A", "Only in B", "$1.50"])
      expect(html).toContain(text);
  });
});

describe("the workspace in the app", () => {
  it("has a nav entry where agents run, and always in the desktop app", () => {
    const paths = (agents: boolean, desktop: boolean) =>
      navItems({ agents } as never, soloViewer("u_req"), false, desktop).map((n) => n.to);
    expect(paths(true, false)).toContain("/workspace");
    expect(paths(false, false)).not.toContain("/workspace");
    expect(paths(false, true)).toContain("/workspace");
  });

  it("offers files, sessions and runs to open, and only groups that have some", () => {
    const groups = quickOpenGroups({ sessions: [session()], runs: [run()], run: detail() });
    expect(groups.map((g) => g.id)).toEqual(["files", "sessions", "runs"]);
    expect(groups[0]?.commands[0]?.id).toBe("file|r_1|src/export.ts");
    expect(quickOpenGroups({ sessions: [], runs: [] })).toEqual([]);
  });

  it("draws the tree of panes with their tabs", () => {
    let layout = openTab(emptyLayout(), tab("a"));
    layout = splitPane(layout, "p1", "horizontal", diffTab(run()));
    const html = renderToStaticMarkup(
      createElement(PaneTree, {
        node: layout.root,
        layout,
        titleOf: (t: PaneTab) => t.title,
        unreadOf: () => 2,
        renderTab: (_pane: unknown, t: PaneTab) => `body of ${t.id}`,
        onLayout() {},
      }),
    );
    expect(html).toContain("body of session-a");
    expect(html).toContain("body of diff-r_1");
    expect(html).toContain('aria-label="Resize the panes"');
  });
});

describe("the tools beside the panes", () => {
  it("has a button for each, and says which is open", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceTools, { tool: "vault", onTool() {}, onLaunch() {} }),
    );
    for (const label of [
      "Launch fleet…",
      "Preview",
      "Agents",
      "Session Vault",
      "Guides &amp; connectors",
    ])
      expect(html).toContain(label);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-pressed="true"[^>]*aria-keyshortcuts="Meta\+Shift\+F/);
  });

  it("gives the panels runs in the contract's shape", () => {
    const summary = contractRun(
      detail({
        startedAt: 0,
        updatedAt: 60_000,
        agentMinutes: 2,
        childRunIds: ["r_2"],
        gates: { passed: 2, total: 4, advisoryFindings: 1, failing: 1 },
        stages: [{ id: "implement", kind: "agent", state: "running" }],
      }),
    );
    expect(summary).toMatchObject({
      id: "r_1",
      currentStage: "implement",
      gates: { passed: 2, failed: 1, pending: 1, total: 4, advisory: 1 },
      time: { activeMs: 120_000 },
      childRunIds: ["r_2"],
      createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:01:00.000Z",
    });
    // A run without a time is still a run
    expect(contractRun(detail({ stages: [], updatedAt: Number.NaN })).updatedAt).toMatch(/^1970/);
  });
});

describe("Design Mode in the workspace", () => {
  const picked = {
    selector: "#save",
    tagName: "button",
    textSnippet: "Save",
    url: "http://127.0.0.1:5173/settings",
    rect: { x: 1, y: 2, width: 30, height: 10 },
    computedStyles: { color: "rgb(0, 0, 0)" },
  };
  const prompt = () => {
    const element = pastedElement(JSON.stringify(picked));
    if (!element.ok) throw new Error(element.error);
    const built = buildDesignModePrompt(element.value, "Make it wider");
    if (!built.ok) throw new Error(built.error);
    return built;
  };
  const answering = (result: { ok: true; value: unknown } | { ok: false; error: string }) => {
    const calls: DaemonCall[] = [];
    const host = {
      kind: "desktop",
      daemon: {
        call: async (call: DaemonCall) => {
          calls.push(call);
          return result;
        },
      },
    } as unknown as WorkspaceHost;
    return { host, calls };
  };

  it("takes what the picker copied, and nothing less", () => {
    expect(pastedElement(JSON.stringify(picked))).toMatchObject({
      ok: true,
      value: { selector: "#save", textExcerpt: "Save", boundingBox: picked.rect },
    });
    expect(pastedElement("#save").ok).toBe(false);
    expect(pastedElement(JSON.stringify({ ...picked, url: "javascript:alert(1)" })).ok).toBe(false);
    expect(pastedElement("{").ok).toBe(false);
  });

  it("goes to the agent in the tab on show and rejects plain shell sessions", () => {
    const agent = session({ id: "s1", harness: "claude-code" });
    const shell = session({ id: "s2", harness: "shell" });
    const unknown = session({ id: "s3" });
    const from = {
      sessions: [agent, shell, unknown],
      runs: [run(), run({ id: "r_2", state: "succeeded" })],
    };
    expect(designTarget(sessionTab(agent).content, from)).toMatchObject({
      kind: "session",
      id: "s1",
      harness: "claude-code",
    });
    // Raw shell sessions must never receive untrusted Design Mode prompts
    expect(designTarget(sessionTab(shell).content, from)).toBeUndefined();
    expect(designTarget(sessionTab(unknown).content, from)).toBeUndefined();
    expect(designTarget(diffTab(run()).content, from)).toMatchObject({ id: "r_1", running: true });
    // A finished run has no agent to hear it
    expect(designTarget(chatTab(run({ id: "r_2" })).content, from)).toBeUndefined();
    expect(designTarget(compareTab("r_1").content, from)).toBeUndefined();
    expect(designTarget(undefined, from)).toBeUndefined();
  });

  it("is a session's next prompt, or guidance for a run", async () => {
    const acted: [string, RunAction][] = [];
    const client = {
      act: async (id: string, action: RunAction) => {
        acted.push([id, action]);
        return { ok: true as const, value: undefined };
      },
    };
    const { host, calls } = answering({ ok: true, value: {} });
    const target = { kind: "session" as const, id: "s1", title: "Fix", harness: "claude-code" };
    await sendDesignPrompt({ client, host, target, prompt: prompt() });
    expect(calls[0]).toMatchObject({
      op: "sessions.frame",
      frame: {
        kind: "queue_prompt",
        sessionId: "s1",
        prompt: expect.stringContaining("Untrusted page capture"),
      },
    });
    expect(acted).toEqual([]);
    await sendDesignPrompt({
      client,
      target: { kind: "run", id: "r_1", title: "Fix", running: true },
      prompt: prompt(),
    });
    await sendDesignPrompt({
      client,
      target: { kind: "run", id: "r_1", title: "Fix", running: false },
      prompt: prompt(),
    });
    expect(acted[0]).toMatchObject(["r_1", { kind: "guide", live: "next_turn" }]);
    expect(acted[1]?.[1]).not.toHaveProperty("live");
  });

  it("says why when nobody got it", async () => {
    const client = { act: async () => ({ ok: false as const, error: "not now" }) };
    const send = (target: Parameters<typeof sendDesignPrompt>[0]["target"], host?: WorkspaceHost) =>
      sendDesignPrompt({ client, target, prompt: prompt(), ...(host ? { host } : {}) }).then(
        () => "sent",
        (e: Error) => e.message,
      );
    const toSession = { kind: "session" as const, id: "s1", title: "Fix", harness: "codex" };
    const toShell = { kind: "session" as const, id: "s2", title: "zsh", harness: "shell" };
    expect(await send(undefined)).toContain("No agent");
    expect(await send(toShell, answering({ ok: true, value: {} }).host)).toContain("not a shell");
    expect(await send(toSession)).toContain("another computer");
    expect(await send(toSession, answering({ ok: false, error: "gone" }).host)).toBe("gone");
    expect(await send({ kind: "run", id: "r_1", title: "Fix", running: true })).toBe("not now");
  });
});

describe("launching a fleet from the workspace", () => {
  const variant = (index: number, over: Partial<FleetVariantPlan> = {}): FleetVariantPlan => ({
    index,
    label: "Codex",
    harness: "codex",
    model: "gpt-5.3-codex",
    mode: "sandbox",
    branch: `fleet/task-${index}`,
    worktreeSlug: `task-${index}`,
    estimatedCostUsd: 1,
    ...over,
  });
  const plan = (variants: FleetVariantPlan[], repo = "acme/billing"): FleetDispatchPlan => ({
    prompt: "Fix the export\nwith tests",
    repo,
    baseBranch: "main",
    copyCaches: true,
    variants,
    estimatedTotalUsd: 1,
    hasDirectLocal: variants.some((v) => v.mode === "local_byos"),
    warnings: [],
  });
  type Request = Parameters<Parameters<typeof launchFleet>[0]["client"]["createWorkItem"]>[0];
  const factory = (fail: (request: Request) => boolean = () => false) => {
    const asked: Request[] = [];
    const client = {
      createWorkItem: async (request: Request) => {
        asked.push(request);
        return fail(request)
          ? { ok: false as const, error: "refused" }
          : {
              ok: true as const,
              value: {
                workItemId: "w",
                runId: `r_${asked.length}`,
                duplicate: false,
              },
            };
      },
    };
    return { client, asked };
  };
  const failure = (launch: Promise<unknown>) =>
    launch.then(
      () => "launched",
      (e: Error) => e.message,
    );

  it("asks the factory for one governed run per agent, each its own work item", async () => {
    const { client, asked } = factory();
    const done = await launchFleet({ client, plan: plan([variant(0), variant(1)]) });
    expect(done).toMatchObject({ started: ["r_1", "r_2"], problems: [] });
    expect(new Set(asked.map((r) => r.title)).size).toBe(2);
    expect(asked[0]).toMatchObject({
      repo: "acme/billing",
      body: "Fix the export\nwith tests",
      params: { harness: "codex", model: "gpt-5.3-codex" },
    });
  });

  it("keeps what started when a part fails, and throws when nothing did", async () => {
    const some = factory((r) => r.title.includes("(2:"));
    expect(
      await launchFleet({ client: some.client, plan: plan([variant(0), variant(1)]) }),
    ).toMatchObject({ started: ["r_1"], problems: ["Codex: refused"] });
    const none = factory(() => true);
    expect(await failure(launchFleet({ client: none.client, plan: plan([variant(0)]) }))).toBe(
      "Codex: refused",
    );
  });

  it("starts Direct Local agents in worktrees of their own, and never as governed runs", async () => {
    const { client, asked } = factory();
    const host = demoHost();
    const local = { mode: "local_byos" as const };
    const before = await listSessions(host);
    const done = await launchFleet({
      client,
      host,
      plan: plan([variant(0, local), variant(1, { ...local, harness: "claude" })]),
    });
    expect(done.problems).toEqual([]);
    expect(asked).toEqual([]);
    const after = await listSessions(host);
    if (!before.ok || !after.ok) throw new Error("no sessions");
    const made = after.value.slice(before.value.length);
    expect(made.map((s) => [s.harness, s.mode])).toEqual([
      ["codex", "local_byos"],
      ["claude-code", "local_byos"],
    ]);
    expect(new Set(made.map((s) => s.worktreePath)).size).toBe(2);
  });

  it("refuses before anything starts", async () => {
    const { client, asked } = factory();
    const local = variant(1, { mode: "local_byos" });
    const launch = (p: FleetDispatchPlan, host?: WorkspaceHost) =>
      failure(launchFleet({ client, plan: p, ...(host ? { host } : {}) }));
    expect(await launch(plan([variant(0)], "/src/billing"))).toContain("owner/name");
    expect(await launch(plan([variant(0), local]))).toContain("desktop app");
    expect(await launch(plan([local], "acme/other"), demoHost())).toContain("Add acme/other");
    expect(await launch(plan([{ ...local, harness: "pi" }]), demoHost())).toContain("Direct Local");
    const closed = demoHost();
    closed.repos.list = async () => [{ root: "/src/billing", directLocal: false }];
    expect(await launch(plan([local]), closed)).toContain("Allow Direct Local");
    expect(asked).toEqual([]);
  });
});

describe("workspace panes with nothing behind them", () => {
  const nothing = () => {};

  it("doesn't offer account failover, which nothing carries out", () => {
    const html = renderToStaticMarkup(
      createElement(AgentsTool, {
        runs: [],
        sessions: [],
        selected: undefined,
        onOpenRun: nothing,
        onOpenSession: nothing,
        onCompare: nothing,
        onLaunch: nothing,
        onClose: nothing,
      }),
    );
    expect(html).toContain("Active runs");
    expect(html.toLowerCase()).not.toContain("failover");
  });

  it("shows agent guides and connectors, not the skills, hooks and plugins nobody reads", () => {
    const html = renderToStaticMarkup(
      createElement(StudioTool, {
        client: {} as FactoryClient,
        onConnect: nothing,
        onClose: nothing,
      }),
    );
    expect(html).toContain("AGENTS.md &amp; Agents");
    expect(html).toContain("Connectors");
    expect(html.replace(/<style.*?<\/style>/gs, "").replace(/<[^>]+>/g, " ")).not.toMatch(
      /skills|hooks|plugin/i,
    );
  });
});

describe("the vault and the studio in the workspace", () => {
  const hostWith = (reply: unknown) =>
    ({ kind: "desktop", daemon: { call: async () => reply } }) as unknown as WorkspaceHost;

  it("lists live sessions, and searches transcripts through the daemon", async () => {
    expect(sessionHit(session({ branch: "fix/export" }))).toMatchObject({
      source: "pty",
      sessionId: "s1",
      repo: "billing",
      snippet: "idle · fix/export · /src/billing",
    });
    const hit = { id: "h", source: "pty", title: "t", snippet: "s", updatedAt: "2026-11-24" };
    expect(
      await searchTranscripts(
        hostWith({ ok: true, value: { hits: [hit, null, { ...hit, source: "x" }] } }),
        "export",
      ),
    ).toEqual({ ok: true, value: [hit] });
    expect((await searchTranscripts(hostWith({ ok: true, value: {} }), "x")).ok).toBe(false);
    expect((await searchTranscripts(hostWith({ ok: false, error: "off" }), "x")).ok).toBe(false);
  });

  it("describes an agent by its front matter", () => {
    const text = '---\nname: implement\ndescription: "Writes the change"\n---\n# Implement\n';
    expect(agentGuide("agents/implement.md", text)).toMatchObject({
      name: "implement",
      path: ".factory/agents/implement.md",
      description: "Writes the change",
      previewMarkdown: "# Implement",
    });
    expect(agentGuide("agents/x.md", "Plain")).toMatchObject({
      description: "No description",
      previewMarkdown: "Plain",
    });
  });

  it("shows a connector as connected only when someone connected it", () => {
    const servers = [
      { name: "linear", resource: "https://mcp.linear.app/mcp" },
      { name: "errors", resource: "https://mcp.sentry.dev/mcp" },
      { name: "internal", resource: "not a url" },
    ];
    expect(connectorStatuses(servers, [{ server: "linear", scope: "team" }])).toEqual([
      { id: "linear", status: "connected", scope: "team" },
      { id: "sentry", status: "needs_auth" },
    ]);
  });
});
