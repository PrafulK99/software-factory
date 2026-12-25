import type { DaemonPtySessionView, RunSummary } from "@agentrail/contracts";
import { terminalDark, terminalLight } from "@agentrail/design-tokens";
import type { PairedClientMessage, PairedHostMessage } from "@agentrail/relay/e2e-pairing";
import { describe, expect, it, vi } from "vitest";
import type { HostSelection, PairedHostView } from "../src/pairing/controller.ts";
import { applyHarnessEvent, type ChatCard, parseMarkdownBlocks } from "../src/sessions/chat.ts";
import {
  createSessionsController,
  type DesktopBackend,
  filterSessions,
  segmentCounts,
} from "../src/sessions/controller.ts";
import { createSessionDetail } from "../src/sessions/detail.ts";
import { createHostedSessionApi } from "../src/sessions/hosted.ts";
import { createNotesController } from "../src/sessions/notes.ts";
import {
  createKeyEncoder,
  createTerminalBuffer,
  parseAnsiLines,
  stepFontSize,
  TERMINAL_KEYS,
  type TerminalKey,
} from "../src/terminal/model.ts";
import {
  createVoiceController,
  insertTranscript,
  offersDictation,
  type VoiceCaptureAdapter,
  type VoiceCaptureEvents,
} from "../src/voice/controller.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const key = (id: string) => TERMINAL_KEYS.find((item) => item.id === id) as TerminalKey;
const texts = (lines: ReturnType<typeof parseAnsiLines>) =>
  lines.map((line) => line.spans.map((span) => span.text).join(""));

describe("ANSI terminal", () => {
  it("styles spans with the theme's colours", () => {
    const source = "\u001b[1;32mok\u001b[0m plain \u001b[38;5;196mred\u001b[48;2;1;2;3mbg\u001b[m";
    const [dark] = parseAnsiLines(source, terminalDark);
    expect(dark?.spans).toEqual([
      { text: "ok", color: terminalDark.green, bold: true },
      { text: " plain " },
      { text: "red", color: "#ff0000" },
      { text: "bg", color: "#ff0000", backgroundColor: "#010203" },
    ]);
    expect(parseAnsiLines(source, terminalLight)[0]?.spans[0]?.color).toBe(terminalLight.green);
    expect(parseAnsiLines("\u001b[7mx", terminalDark)[0]?.spans[0]).toMatchObject({
      color: terminalDark.background,
      backgroundColor: terminalDark.foreground,
    });
  });

  it("handles carriage returns, erases, titles and sequences split across chunks", () => {
    const buffer = createTerminalBuffer();
    for (const chunk of ["10%\r20%", "\r\u001b[", "Kdone\r\n\u001b]0;title", "\u0007a\tb\bc\n"]) {
      buffer.write(chunk);
    }
    expect(texts(buffer.lines())).toEqual(["done", "a       c"]);
    buffer.write("\u001b[2J\u001b[Hfresh");
    expect(texts(buffer.lines())).toEqual(["fresh"]);
  });

  it("keeps at most 2,000 lines and wraps an endless one", () => {
    const buffer = createTerminalBuffer();
    buffer.write(Array.from({ length: 2_500 }, (_, i) => `line ${i}`).join("\r\n"));
    const lines = buffer.lines();
    expect(lines).toHaveLength(2_000);
    expect(texts(lines).at(0)).toBe("line 500");
    expect(texts(lines).at(-1)).toBe("line 2499");
    expect(buffer.lines()[0]).toBe(lines[0]);
    expect(parseAnsiLines("x".repeat(5_000))).toHaveLength(3);
  });

  it("encodes accessory keys with sticky Ctrl and Alt", () => {
    const encoder = createKeyEncoder();
    expect(encoder.press(key("esc"))).toBe("\u001b");
    expect(encoder.press(key("tab"))).toBe("\t");
    expect(["up", "down", "left", "right"].map((id) => encoder.press(key(id)))).toEqual([
      "\u001b[A",
      "\u001b[B",
      "\u001b[D",
      "\u001b[C",
    ]);
    for (const [char, code] of [
      ["c", "\u0003"],
      ["d", "\u0004"],
      ["z", "\u001a"],
      ["l", "\u000c"],
    ] as const) {
      expect(encoder.press(key("ctrl"))).toBeUndefined();
      expect(encoder.type(char)).toBe(code);
      expect(encoder.type(char)).toBe(char);
    }
    encoder.press(key("alt"));
    expect(encoder.type("b")).toBe("\u001bb");
    encoder.press(key("ctrl"));
    expect(encoder.press(key("up"))).toBe("\u001b[1;5A");
    encoder.press(key("ctrl"));
    encoder.press(key("ctrl"));
    expect(encoder.modifiers()).toEqual({ ctrl: false, alt: false });
    expect([stepFontSize(9, -1), stepFontSize(12, 1), stepFontSize(22, 1)]).toEqual([9, 13, 22]);
  });
});

describe("chat cards", () => {
  it("builds messages, tool calls and plans from harness events", () => {
    let cards: ChatCard[] = [];
    const events = [
      { type: "message.delta", messageId: "m1", channel: "assistant", text: "Look" },
      { type: "message.delta", messageId: "m1", channel: "assistant", text: "ing" },
      { type: "tool.started", callId: "c1", name: "Bash", input: { command: "ls" } },
      { type: "tool.completed", callId: "c1", name: "Bash", status: "ok", output: "README.md" },
      { type: "plan.updated", items: [{ text: "Fix", done: false }] },
      { type: "plan.updated", items: [{ text: "Fix", done: true }] },
      { type: "usage" },
    ];
    events.forEach((event, i) => {
      cards = applyHarnessEvent(cards, event, String(i));
    });
    expect(cards).toMatchObject([
      { kind: "message", role: "assistant", text: "Looking" },
      { kind: "tool", name: "Bash", status: "done", output: "README.md" },
      { kind: "plan", items: [{ text: "Fix", done: true }] },
    ]);
  });

  it("splits Markdown and never loads a remote image by itself", () => {
    const blocks = parseMarkdownBlocks(
      "# Title\n- one\n```ts\nconst a = 1;\n```\n![shot](https://example.invalid/a.png)\n![x](file:///etc/passwd)",
    );
    expect(blocks.map((block) => block.kind)).toEqual([
      "heading",
      "item",
      "code",
      "image",
      "paragraph",
    ]);
    expect(blocks[3]).toMatchObject({ remote: true });
  });
});

function run(id: string, status: RunSummary["status"], updatedAt = "2026-12-16T09:00:00.000Z") {
  return {
    id,
    status,
    updatedAt,
    workItem: { id: "wi_1", title: `Run ${id}` },
    workflow: { name: "fix", version: 1 },
  } as unknown as RunSummary;
}

function terminalView(id: string, patch: Partial<DaemonPtySessionView> = {}): DaemonPtySessionView {
  return {
    id,
    title: `Terminal ${id}`,
    repoRoot: "/repo",
    worktreePath: "/repo",
    mode: "local_byos",
    status: "running",
    unreadCount: 0,
    cols: 80,
    rows: 24,
    createdAt: "2026-12-16T08:00:00.000Z",
    lastActivityAt: "2026-12-16T10:00:00.000Z",
    queuedPrompts: 0,
    ...patch,
  };
}

/** A paired desktop that records what the phone sends. */
function fakeDesktop() {
  const sent: PairedClientMessage[] = [];
  let connected = true;
  let onMessage: (hostId: string, message: PairedHostMessage) => void = () => {};
  const listeners = new Set<() => void>();
  const messageListeners = new Set<typeof onMessage>();
  onMessage = (hostId, message) => {
    for (const listener of messageListeners) listener(hostId, message);
  };
  const desktop: DesktopBackend = {
    getSnapshot: () => ({
      status: "idle",
      activeHostId: "all" as HostSelection,
      hosts: [{ record: { hostId: "h_desk", hostName: "Desk" }, connected } as PairedHostView],
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => void messageListeners.delete(listener);
    },
    async send(_hostId, message) {
      sent.push(message);
      return { ok: true };
    },
  };
  return {
    desktop,
    sent,
    receive: (message: PairedHostMessage) => onMessage("h_desk", message),
    list(views: DaemonPtySessionView[], allowRemoteInput = false) {
      onMessage("h_desk", { kind: "sessions", sessions: views, runners: [], allowRemoteInput });
    },
    setConnected(value: boolean) {
      connected = value;
      for (const listener of listeners) listener();
    },
  };
}

async function fleet(runs: RunSummary[] = [run("r_one", "running")]) {
  const desk = fakeDesktop();
  const feed = createSessionsController({
    client: { listRuns: async () => ({ ok: true, value: runs }) },
    desktop: desk.desktop,
  });
  await feed.refresh();
  return { desk, feed };
}

describe("unified session list", () => {
  it("merges hosted runs and desktop terminals into segments per host", async () => {
    const { desk, feed } = await fleet([
      run("r_one", "running"),
      run("r_two", "awaiting_approval"),
      run("r_done", "succeeded"),
    ]);
    desk.list([
      terminalView("s_1"),
      terminalView("s_2", { status: "idle", mode: "sandbox", unreadCount: 3 }),
      terminalView("s_3", { status: "exited", exitCode: 1 }),
    ]);
    const { sessions } = feed.getSnapshot();
    expect(segmentCounts(sessions)).toEqual({ active: 2, needs_input: 1, idle: 1, all: 5 });
    expect(filterSessions(sessions, "needs_input").map((s) => s.id)).toEqual(["r_two"]);
    expect(
      filterSessions(sessions, "all", "h_desk")
        .map((s) => s.id)
        .sort(),
    ).toEqual(["s_1", "s_2", "s_3"]);
    expect(filterSessions(sessions, "idle")[0]).toMatchObject({ mode: "sandbox", unread: true });
    expect(feed.find("s_1")).toMatchObject({ mode: "direct_local", key: "desktop~h_desk~s_1" });
    expect(feed.find("hosted~r_two")?.unread).toBe(true);
    feed.markSeen("hosted~r_two");
    expect(feed.find("hosted~r_two")?.unread).toBe(false);
    desk.setConnected(false);
    expect(feed.find("s_1")).toMatchObject({ statusLabel: "Disconnected", connected: false });
  });

  it("asks the desktop to upgrade a runner only when it allows input", async () => {
    const { desk, feed } = await fleet([]);
    desk.list([], false);
    expect(await feed.upgradeRunner("h_desk", "ci-box")).toBe(false);
    desk.receive({ kind: "permissions", allowRemoteInput: true });
    expect(await feed.upgradeRunner("h_desk", "ci-box")).toBe(true);
    expect(desk.sent.at(-1)).toEqual({ kind: "upgrade_runner", runnerId: "ci-box" });
    desk.receive({ kind: "upgrade_result", runnerId: "ci-box", ok: true });
    expect(feed.getSnapshot().notice).toBe("Upgraded ci-box.");
  });
});

describe("a desktop session", () => {
  async function open(
    patch: Partial<DaemonPtySessionView> = {},
    confirmUser = vi.fn(async () => true),
  ) {
    const { desk, feed } = await fleet([]);
    desk.list([terminalView("s_1", patch)], false);
    const detail = createSessionDetail({
      sessionKey: "desktop~h_desk~s_1",
      feed,
      desktop: desk.desktop,
      confirmUser,
    });
    detail.open();
    const allow = () => desk.receive({ kind: "permissions", allowRemoteInput: true });
    const writes = () => desk.sent.filter((m) => !["attach", "list_sessions"].includes(m.kind));
    return { desk, detail, allow, writes, confirmUser };
  }

  it("mirrors output but stays read-only until the desktop allows input", async () => {
    const { desk, detail, writes, confirmUser } = await open();
    expect(desk.sent).toContainEqual({ kind: "attach", sessionId: "s_1" });
    desk.receive({ kind: "snapshot", session: terminalView("s_1"), seq: 1, data: "hello\r\n" });
    desk.receive({ kind: "output", sessionId: "s_1", seq: 2, data: "world" });
    expect(texts(detail.terminalLines(terminalDark))).toEqual(["hello", "world"]);
    expect(detail.getSnapshot().readOnlyReason).toContain("Read-only");
    expect(await detail.sendTerminal("ls\r")).toBe(false);
    expect(await detail.queuePrompt("delete it all")).toBe(false);
    expect(detail.getSnapshot().draft).toBe("delete it all");
    expect(writes()).toEqual([]);
    expect(confirmUser).not.toHaveBeenCalled();
    detail.close();
    expect(desk.sent.at(-1)).toEqual({ kind: "detach", sessionId: "s_1" });
  });

  it("verifies the user once, then keeps keystrokes in order", async () => {
    const { detail, allow, writes, confirmUser } = await open();
    allow();
    await Promise.all([detail.sendTerminal("a"), detail.sendTerminal("b")]);
    expect(writes()).toEqual([
      { kind: "input", sessionId: "s_1", data: "a" },
      { kind: "input", sessionId: "s_1", data: "b" },
    ]);
    expect(confirmUser).toHaveBeenCalledTimes(1);
  });

  it("sends nothing to a Direct Local terminal when the user can't be verified", async () => {
    const { detail, allow, writes } = await open(
      {},
      vi.fn(async () => false),
    );
    allow();
    expect(await detail.sendTerminal("a")).toBe(false);
    expect(await detail.queuePrompt("go")).toBe(false);
    expect(detail.getSnapshot().error).toContain("verify");
    expect(writes()).toEqual([]);
  });

  it("queues for a busy agent, or interrupts before sending", async () => {
    const { detail, allow, writes } = await open();
    allow();
    expect(await detail.queuePrompt("after this")).toBe(true);
    expect(detail.getSnapshot()).toMatchObject({ draft: "", delivery: "queue" });
    expect(detail.getSnapshot().cards.at(-1)).toMatchObject({ role: "you", queued: true });
    detail.setDelivery("interrupt");
    detail.setDraft("stop and do this");
    await detail.send();
    expect(writes().map((message) => message.kind)).toEqual([
      "queue_prompt",
      "interrupt",
      "queue_prompt",
    ]);
  });
});

function sse(messages: string[]): Response {
  return new Response(messages.join(""), { headers: { "content-type": "text/event-stream" } });
}

describe("a hosted session", () => {
  const event = (seq: number, body: Record<string, unknown>) =>
    `data: ${JSON.stringify({ runId: "r_one", leaseId: "l_1", seq, event: body })}\n\n`;

  async function open(status: RunSummary["status"] = "running", end = true) {
    const runs = [run("r_one", status)];
    const { desk, feed } = await fleet(runs);
    const actOnRun = vi.fn(async () => ({ ok: true as const, value: { ok: true as const } }));
    const requests: { path: string; key: string | undefined; body: Record<string, unknown> }[] = [];
    const view = { leaseId: "l_1", controlId: "k_1", state: "held", expiresAt: 5 };
    const hosted = createHostedSessionApi(async (path, init) => {
      requests.push({
        path,
        key: init.headers?.["idempotency-key"],
        body: init.body ? JSON.parse(init.body) : {},
      });
      if (path.endsWith("/session")) {
        const message = { type: "message.completed", messageId: "m1", text: "Hi" };
        const last = end ? "event: end\ndata: {}\n\n" : "";
        return sse([event(1, message), event(1, message), last]);
      }
      if (path.includes("/output")) {
        return sse(['event: output\ndata: {"text":"README.md\\r\\n"}\n\n']);
      }
      return Response.json(view);
    });
    const detail = createSessionDetail({
      sessionKey: "r_one",
      feed,
      desktop: desk.desktop,
      client: {
        actOnRun,
        getRun: async () => ({
          ok: true,
          value: {
            run: run("r_one", status),
            sandbox: { leaseId: "l_1", commandControl: true },
            evidence: [],
            events: [],
          },
        }),
      },
      hosted,
      confirmUser: async () => false,
      schedule: () => () => {},
    });
    detail.open();
    for (let i = 0; i < 20; i++) await tick();
    return { detail, actOnRun, requests, runs, feed };
  }

  it("shows the live transcript once and guides a running agent", async () => {
    const { detail, actOnRun } = await open();
    const { cards, streamNotice } = detail.getSnapshot();
    expect(cards.filter((card) => card.kind === "message")).toHaveLength(1);
    expect(streamNotice).toBe("No agent attempt is running.");
    await detail.queuePrompt("also add a test");
    expect(actOnRun).toHaveBeenLastCalledWith("r_one", {
      kind: "guide",
      message: "also add a test",
      live: "next_turn",
    });
    detail.setDelivery("interrupt");
    detail.setDraft("stop");
    await detail.send();
    expect(actOnRun).toHaveBeenLastCalledWith("r_one", {
      kind: "guide",
      message: "stop",
      live: "interrupt",
    });
    detail.close();
  });

  it("reports a dropped stream, and keeps a run on screen after it finishes", async () => {
    const { detail, runs, feed } = await open("running", false);
    expect(detail.getSnapshot().streamNotice).toContain("dropped");
    runs.splice(0, 1, run("r_one", "succeeded"));
    await feed.refresh();
    expect(detail.getSnapshot().session).toMatchObject({ status: "ended", running: false });
    detail.close();
  });

  it("takes control, runs a command and hands the run back", async () => {
    const { detail, requests } = await open();
    expect(await detail.takeControl()).toBe(true);
    expect(detail.getSnapshot().control.phase).toBe("held");
    expect(await detail.runCommand("ls")).toBe(true);
    for (let i = 0; i < 20; i++) await tick();
    expect(texts(detail.terminalLines(terminalDark))).toContain("README.md");
    expect(await detail.release("resume")).toBe(true);
    const writes = requests.filter((request) => request.path.includes("/control") && request.key);
    expect(writes.map((request) => request.path.split("/session/")[1])).toEqual([
      "control",
      "control/commands",
      "control/release",
    ]);
    for (const write of writes) expect(write.key).toBe(write.body.key as string);
    detail.close();
  });
});

describe("workspace notes", () => {
  it("lists notes, saves a new one, then revises it", async () => {
    const recordContext = vi.fn(async () => ({
      ok: true as const,
      value: { recordId: "c_1", revision: 1, digest: "sha256:a" },
    }));
    const reviseNote = vi.fn(async () => ({
      ok: false as const,
      status: 409,
      error: "stale",
    }));
    const notes = createNotesController({
      client: {
        recordContext,
        getContext: async () => ({ ok: false, error: { message: "gone", status: 404 } }),
        listContext: async () => ({
          ok: true,
          value: {
            hits: [
              { id: "c_0", title: "Keep", kind: "note", status: "active", supersededBy: [] },
              { id: "c_9", title: "Rule", kind: "decision", status: "active", supersededBy: [] },
            ] as never,
          },
        }),
      },
      hosted: { reviseNote },
    });
    await notes.list();
    expect(notes.getSnapshot().notes).toEqual([{ id: "c_0", title: "Keep" }]);
    notes.create();
    expect(await notes.save()).toBe(false);
    notes.edit({ title: "Plan", body: "- [ ] ship" });
    expect(await notes.save()).toBe(true);
    expect(recordContext).toHaveBeenCalledWith({
      kind: "note",
      content: { scope: { level: "team" }, title: "Plan", body: "- [ ] ship" },
    });
    notes.edit({ body: "- [x] ship" });
    expect(await notes.save()).toBe(false);
    expect(notes.getSnapshot().error).toContain("changed somewhere else");
    expect(notes.getSnapshot().editing?.body).toBe("- [x] ship");
  });
});

describe("voice dictation", () => {
  function engine(allowed = true) {
    let events: VoiceCaptureEvents | undefined;
    const cancel = vi.fn();
    const adapter: VoiceCaptureAdapter = {
      engine: "on_device",
      isAvailable: () => true,
      requestPermission: async () => allowed,
      async start(next) {
        events = next;
        return { stop: () => next.onFinal(" run the tests "), cancel };
      },
    };
    return { adapter, cancel, events: () => events as VoiceCaptureEvents };
  }

  it("is offered only when the build has a speech engine", () => {
    expect(offersDictation([])).toBe(false);
    expect(offersDictation([engine().adapter])).toBe(true);
  });

  it("moves through permission, listening and transcribing into the composer", async () => {
    const speech = engine();
    let draft = "Please";
    const voice = createVoiceController({
      adapters: [speech.adapter],
      onTranscript: (text) => {
        draft = insertTranscript(draft, text);
      },
    });
    const statuses: string[] = [];
    voice.subscribe(() => statuses.push(voice.getSnapshot().status));
    await voice.toggle();
    speech.events().onPartial("run the");
    expect(voice.getSnapshot()).toEqual({ status: "listening", partial: "run the" });
    await voice.toggle();
    expect(draft).toBe("Please run the tests");
    expect(statuses).toEqual([
      "requesting_permission",
      "listening",
      "listening",
      "transcribing",
      "idle",
    ]);
  });

  it("ignores a recording that was cancelled", async () => {
    const speech = engine();
    const heard: string[] = [];
    const voice = createVoiceController({
      adapters: [speech.adapter],
      onTranscript: (text) => heard.push(text),
    });
    await voice.start();
    voice.cancel();
    speech.events().onFinal("too late");
    expect(speech.cancel).toHaveBeenCalled();
    expect(heard).toEqual([]);
    expect(voice.getSnapshot().status).toBe("idle");
  });

  it("reports a refusal and a build with no speech engine", async () => {
    for (const [adapters, message] of [
      [[engine(false).adapter], "not allowed"],
      [[], "isn’t available"],
    ] as const) {
      const voice = createVoiceController({ adapters, onTranscript: () => {} });
      await voice.start();
      expect(voice.getSnapshot()).toMatchObject({ status: "error" });
      expect(voice.getSnapshot().error).toContain(message);
    }
  });
});

describe("ANSI parser malformed sequence hardening", () => {
  it("ignores colon-separated cursor params and bounds tab expansion without freezing", () => {
    const parser = createTerminalBuffer();
    parser.write("ab\x1b[1:2G\tcde");
    const rendered = parser
      .lines()
      .map((line) => line.spans.map((s) => s.text).join(""))
      .join("\n");
    expect(rendered).toContain("ab");
    expect(rendered).toContain("cde");
  });
});
