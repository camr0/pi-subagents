/**
 * conversation-viewer.ts — Live conversation overlay for viewing agent sessions.
 *
 * Displays a scrollable, live-updating view of an agent's conversation.
 * Subscribes to session events for real-time streaming updates.
 */

import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { type AgentSession, AssistantMessageComponent, BashExecutionComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Input, matchesKey, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { renderAgentName } from "../agent-color.js";
import { extractText } from "../context.js";
import type { AgentRecord } from "../types.js";
import { getLifetimeTotal, getSessionContextPercent } from "../usage.js";
import type { Theme } from "./agent-widget.js";
import { type AgentActivity, buildInvocationTags, describeActivity, fgPreservingNestedStyles, formatDuration, formatSessionTokens, getPromptModeLabel } from "./agent-widget.js";
import { createViewerKeys, type ViewerKeybindings, type ViewerKeys } from "./viewer-keys.js";

/** Base lines consumed by chrome: top border + header + header sep + footer sep + footer + bottom border. */
const CHROME_LINES_BASE = 6;
const MIN_VIEWPORT = 3;

/** Format elapsed ms as a compact duration (e.g. "3m 24s"), matching pi-tasks. */
function formatTaskElapsed(ms: number): string {
  return `(${formatDurationShort(ms)})`;
}

function formatDurationShort(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}
/** Prompt-zone markers are valid only in pi's top-level transcript, not a framed overlay. */
const OSC133_PROMPT_MARKER = /\x1b]133;[ABC](?:\x07|\x1b\\)/g;

/** One task from a co-loaded @tintinweb/pi-tasks snapshot. Mirrors pi-tasks'
 *  TaskWidgetSnapshotTask so the viewer can render the task list its own way. */
export interface ViewerTaskSnapshot {
  id: string;
  subject: string;
  status: string;
  activeForm?: string;
  owner?: string;
  agentId?: string;
  blocks: string[];
  blockedBy: string[];
  /** Whether this task is the animated (spinner) one right now. */
  active: boolean;
  /** Frozen-aware elapsed ms — settled to busy-only time when idle. */
  elapsedMs: number;
  inputTokens: number;
  outputTokens: number;
}

/** Live task-list state pulled from pi-tasks via the tasks:rpc:state RPC. */
export interface ViewerTaskState {
  /** Whether anything is running (main run or subagent). */
  busy: boolean;
  tasks: ViewerTaskSnapshot[];
}

/** Options controlling how the conversation viewer renders. */
export interface ConversationViewerOptions {
  /** Overlay height as a percentage of terminal rows; also caps the content viewport. Default 70. */
  viewerHeightPct?: number;
  /** Render with pi's rich message components instead of raw text. Default false. */
  rich?: boolean;
  /** Working directory for tool/bash components in rich mode. Default process.cwd(). */
  cwd?: string;
  /** Poll a live task list (from pi-tasks) and render it as a pinned panel.
   *  Omitted → no task panel (graceful when pi-tasks is not loaded). */
  getTaskState?: () => Promise<ViewerTaskState | undefined>;
  /** Milliseconds between task-state polls. Default 1000. */
  taskPollMs?: number;
}

export class ConversationViewer implements Component {
  private scrollOffset = 0;
  private autoScroll = true;
  private unsubscribe: (() => void) | undefined;
  private lastInnerW = 0;
  private closed = false;
  /** Two-press confirm guard for the stop key, so a stray key can't kill the agent. */
  private stopArmed = false;
  private keys: ViewerKeys;
  /** Steering composer — present while the user is typing a message to the agent. */
  private composer: Input | undefined;
  /** Latest task-list state pulled from pi-tasks (undefined until first poll). */
  private taskState: ViewerTaskState | undefined;
  /** Timer driving task-state polling, while the viewer is open. */
  private taskPollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private tui: TUI,
    private session: AgentSession,
    private record: AgentRecord,
    private activity: AgentActivity | undefined,
    private theme: Theme,
    private done: (result: undefined) => void,
    /** Abort the agent shown here. Omitted → no stop affordance (e.g. read-only history). */
    private onStop?: () => void,
    /** User keybindings from `ctx.ui.custom()`. Omitted → hardcoded defaults. */
    keybindings?: ViewerKeybindings,
    /** Send a steering message to the agent. Omitted → no compose affordance. */
    private onSteer?: (message: string) => void,
    private options: ConversationViewerOptions = {},
  ) {
    this.keys = createViewerKeys(keybindings);
    this.unsubscribe = session.subscribe(() => {
      if (this.closed) return;
      this.tui.requestRender();
    });
    if (this.options.getTaskState) {
      this.startTaskPolling();
    }
  }

  handleInput(data: string): void {
    // While composing a steer message, the input owns all keys (Enter sends,
    // Esc cancels — both wired in openComposer()). Editing keys flow through.
    if (this.composer) {
      this.composer.handleInput(data);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.closed = true;
      this.done(undefined);
      return;
    }

    // Enter opens the steering composer (only while the agent can still be
    // steered) — then type + Enter sends, Esc or an empty submit returns. When
    // not steerable, fall through so the key still disarms a pending stop.
    if (matchesKey(data, "enter") && this.canSteer()) {
      this.stopArmed = false;
      this.openComposer();
      return;
    }

    // Stop/abort the agent (only while it can still be stopped). Two-press:
    // first "x" arms, second confirms — any other key disarms.
    if (matchesKey(data, "x")) {
      if (this.isStoppable()) {
        if (this.stopArmed) {
          this.stopArmed = false;
          this.onStop?.();
        } else {
          this.stopArmed = true;
        }
        this.tui.requestRender();
      }
      return;
    }
    if (this.stopArmed) this.stopArmed = false;

    const totalLines = this.contentLines(this.lastInnerW).length;
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, totalLines - viewportHeight);

    if (this.keys.scrollUp(data)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.keys.scrollDown(data)) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (this.keys.pageUp(data)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
      this.autoScroll = false;
    } else if (this.keys.pageDown(data)) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "home")) {
      this.scrollOffset = 0;
      this.autoScroll = false;
    } else if (matchesKey(data, "end")) {
      this.scrollOffset = maxScroll;
      this.autoScroll = true;
    }
  }

  render(width: number): string[] {
    if (width < 6) return []; // too narrow for any meaningful rendering
    const th = this.theme;
    const innerW = width - 4; // border + padding
    this.lastInnerW = innerW;
    const lines: string[] = [];

    const pad = (s: string, len: number) => {
      const vis = visibleWidth(s);
      return s + " ".repeat(Math.max(0, len - vis));
    };
    const row = (content: string) =>
      th.fg("border", "│") + " " + truncateToWidth(pad(content, innerW), innerW, "...", true) + " " + th.fg("border", "│");
    const hrTop = th.fg("border", `╭${"─".repeat(width - 2)}╮`);
    const hrBot = th.fg("border", `╰${"─".repeat(width - 2)}╯`);
    const hrMid = row(th.fg("dim", "─".repeat(innerW)));

    // Header
    lines.push(hrTop);
    const modeLabel = getPromptModeLabel(this.record.type);
    const modeTag = modeLabel ? ` ${th.fg("dim", `(${modeLabel})`)}` : "";
    const statusIcon = this.record.status === "running"
      ? th.fg("accent", "●")
      : this.record.status === "completed"
        ? th.fg("success", "✓")
        : this.record.status === "error"
          ? th.fg("error", "✗")
          : th.fg("dim", "○");
    const duration = formatDuration(this.record.startedAt, this.record.completedAt);

    const headerParts: string[] = [duration];
    const toolUses = this.activity?.toolUses ?? this.record.toolUses;
    if (toolUses > 0) headerParts.unshift(`${toolUses} tool${toolUses === 1 ? "" : "s"}`);
    const tokens = getLifetimeTotal(this.activity?.lifetimeUsage);
    if (tokens > 0) {
      const percent = getSessionContextPercent(this.activity?.session);
      headerParts.push(formatSessionTokens(tokens, percent, th, this.record.compactionCount));
    }

    lines.push(row(
      `${statusIcon} ${renderAgentName(this.record.type, th, { bold: true })}${modeTag}  ${th.fg("muted", this.record.description)} ${th.fg("dim", "·")} ${fgPreservingNestedStyles(th, "dim", headerParts.join(" · "))}`,
    ));
    const invocationLine = this.invocationLine();
    if (invocationLine) lines.push(row(invocationLine));
    lines.push(hrMid);

    // Pinned task-list panel (from pi-tasks) — always visible, above the scroll
    // viewport, so the conversation scrolls beneath it. Rendered only when the
    // co-loaded pi-tasks extension answered the RPC with a non-empty list.
    const taskPanel = this.taskPanelLines(innerW);
    if (taskPanel.length > 0) {
      for (const line of taskPanel) {
        lines.push(row(line));
      }
      lines.push(hrMid);
    }

    // Content area — rebuild every render (live data, no cache needed)
    const contentLines = this.contentLines(innerW);
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, contentLines.length - viewportHeight);

    if (this.autoScroll) {
      this.scrollOffset = maxScroll;
    }

    const visibleStart = Math.min(this.scrollOffset, maxScroll);
    const visible = contentLines.slice(visibleStart, visibleStart + viewportHeight);

    for (let i = 0; i < viewportHeight; i++) {
      lines.push(row(visible[i] ?? ""));
    }

    // Footer
    lines.push(hrMid);
    if (this.composer) {
      // Composer row: the Input renders its own `> ` prompt and cursor.
      lines.push(row(this.composer.render(innerW)[0] ?? ""));
      const composeHint = th.fg("dim", "Enter send · Esc cancel");
      const composeLeft = th.fg("accent", "✎ steer");
      const composeGap = Math.max(1, innerW - visibleWidth(composeLeft) - visibleWidth(composeHint));
      lines.push(row(composeLeft + " ".repeat(composeGap) + composeHint));
    } else {
      // Actions on the left, navigation on the right. The scroll hint keeps its
      // full key list so the less-obvious bindings stay discoverable; it leads
      // the right group so "Esc close" is the only part that truncates first.
      const sep = th.fg("dim", " · ");
      const actions: string[] = [];
      if (this.canSteer()) actions.push(th.fg("dim", "Enter steer"));
      if (this.isStoppable()) {
        actions.push(this.stopArmed ? th.fg("error", "x again to STOP") : th.fg("dim", "x stop"));
      }
      const footerRight = th.fg("dim", "↑↓ scroll · PgUp/PgDn or Shift+↑↓ · Esc close");

      // Prepend the line-count/scroll-% readout only when there's spare width —
      // it's the first thing dropped so it never crowds out the hints.
      const scrollPct = contentLines.length <= viewportHeight
        ? "100%"
        : `${Math.round(((visibleStart + viewportHeight) / contentLines.length) * 100)}%`;
      const count = th.fg("dim", `${contentLines.length} lines · ${scrollPct}`);
      const withCount = [count, ...actions].join(sep);
      const footerLeft = visibleWidth(withCount) + visibleWidth(footerRight) + 1 <= innerW
        ? withCount
        : actions.join(sep);

      const footerGap = Math.max(1, innerW - visibleWidth(footerLeft) - visibleWidth(footerRight));
      lines.push(row(footerLeft + " ".repeat(footerGap) + footerRight));
    }
    lines.push(hrBot);

    return lines;
  }

  /** Stoppable only when a stop handler exists and the agent is still active. */
  private isStoppable(): boolean {
    return !!this.onStop && (this.record.status === "running" || this.record.status === "queued");
  }

  /** Steerable only when a steer handler exists and the agent is still active. */
  private canSteer(): boolean {
    return !!this.onSteer && (this.record.status === "running" || this.record.status === "queued");
  }

  /** Open the inline steering composer and route subsequent input to it. */
  private openComposer(): void {
    const input = new Input();
    input.focused = true;
    input.onSubmit = (value: string) => {
      const message = value.trim();
      this.composer = undefined;
      if (message) this.onSteer?.(message);
      this.tui.requestRender();
    };
    input.onEscape = () => {
      this.composer = undefined;
      this.tui.requestRender();
    };
    this.composer = input;
    this.tui.requestRender();
  }

  invalidate(): void { /* no cached state to clear */ }

  /** Kick off task-state polling and do an initial fetch so the panel appears
   *  without waiting a full poll interval. Poll mutations fire requestRender. */
  private startTaskPolling(): void {
    const get = this.options.getTaskState;
    if (!get) return;
    const poll = async () => {
      if (this.closed) return;
      try {
        const state = await get();
        if (this.closed) return;
        this.taskState = state;
      } catch {
        if (this.closed) return;
        this.taskState = undefined;
      }
      this.tui.requestRender();
    };
    void poll();
    this.taskPollTimer = setInterval(poll, this.options.taskPollMs ?? 1000);
  }

  private stopTaskPolling(): void {
    if (this.taskPollTimer) {
      clearInterval(this.taskPollTimer);
      this.taskPollTimer = undefined;
    }
  }

  dispose(): void {
    this.closed = true;
    this.stopTaskPolling();
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
  }

  // ---- Private ----

  private viewportHeight(): number {
    // Cap mirrors the overlay's maxHeight — otherwise the viewer would render
    // more lines than the overlay shows and clip the footer.
    const pct = this.options.viewerHeightPct ?? 70;
    const maxRows = Math.floor((this.tui.terminal.rows * pct) / 100);
    return Math.max(MIN_VIEWPORT, maxRows - this.chromeLines());
  }

  private chromeLines(): number {
    // The composer adds one row above the footer hint while it's open.
    const taskPanel = this.taskPanelLines(this.lastInnerW);
    const taskPanelChrome = taskPanel.length > 0 ? taskPanel.length + 1 : 0;
    return CHROME_LINES_BASE + (this.invocationLine() ? 1 : 0) + (this.composer ? 1 : 0) + taskPanelChrome;
  }

  private invocationLine(): string | undefined {
    const { modelName, tags } = buildInvocationTags(this.record.invocation);
    const parts = modelName ? [modelName, ...tags] : tags;
    if (parts.length === 0) return undefined;
    return this.theme.fg("dim", `  ↳ ${parts.join(" · ")}`);
  }

  private contentLines(width: number): string[] {
    return this.options.rich ? this.buildRichContent(width) : this.buildContentLines(width);
  }

  private buildContentLines(width: number): string[] {
    if (width <= 0) return [];

    const th = this.theme;
    const messages = this.session.messages;
    const lines: string[] = [];

    if (messages.length === 0) {
      lines.push(th.fg("dim", "(waiting for first message...)"));
      return lines;
    }

    let needsSeparator = false;
    for (const msg of messages) {
      if (msg.role === "user") {
        const text = typeof msg.content === "string"
          ? msg.content
          : extractText(msg.content);
        if (!text.trim()) continue;
        if (needsSeparator) lines.push(th.fg("dim", "───"));
        lines.push(th.fg("accent", "[User]"));
        for (const line of wrapTextWithAnsi(text.trim(), width)) {
          lines.push(line);
        }
      } else if (msg.role === "assistant") {
        const textParts: string[] = [];
        const toolCalls: string[] = [];
        for (const c of msg.content) {
          if (c.type === "text" && c.text) textParts.push(c.text);
          else if (c.type === "toolCall") {
            toolCalls.push((c as any).name ?? (c as any).toolName ?? "unknown");
          }
        }
        if (needsSeparator) lines.push(th.fg("dim", "───"));
        lines.push(th.bold("[Assistant]"));
        if (textParts.length > 0) {
          for (const line of wrapTextWithAnsi(textParts.join("\n").trim(), width)) {
            lines.push(line);
          }
        }
        for (const name of toolCalls) {
          lines.push(truncateToWidth(th.fg("muted", `  [Tool: ${name}]`), width));
        }
      } else if (msg.role === "toolResult") {
        const text = extractText(msg.content);
        const truncated = text.length > 500 ? text.slice(0, 500) + "... (truncated)" : text;
        if (!truncated.trim()) continue;
        if (needsSeparator) lines.push(th.fg("dim", "───"));
        lines.push(th.fg("dim", "[Result]"));
        for (const line of wrapTextWithAnsi(truncated.trim(), width)) {
          lines.push(th.fg("dim", line));
        }
      } else if ((msg as any).role === "bashExecution") {
        const bash = msg as any;
        if (needsSeparator) lines.push(th.fg("dim", "───"));
        lines.push(truncateToWidth(th.fg("muted", `  $ ${bash.command}`), width));
        if (bash.output?.trim()) {
          const out = bash.output.length > 500
            ? bash.output.slice(0, 500) + "... (truncated)"
            : bash.output;
          for (const line of wrapTextWithAnsi(out.trim(), width)) {
            lines.push(th.fg("dim", line));
          }
        }
      } else {
        continue;
      }
      needsSeparator = true;
    }

    // Streaming indicator for running agents
    if (this.record.status === "running" && this.activity) {
      const act = describeActivity(this.activity.activeTools, this.activity.responseText);
      lines.push("");
      lines.push(truncateToWidth(th.fg("accent", "▍ ") + th.fg("dim", act), width));
    }

    return lines.map(l => truncateToWidth(l, width));
  }

  /**
   * Rich rendering — mirrors the main TUI's renderSessionItems: one component
   * per message, tool calls get a ToolExecutionComponent, and later toolResult
   * messages are matched back into their box by toolCallId.
   */
  private buildRichContent(width: number): string[] {
    if (width <= 0) return [];
    const container = new Container();
    const pendingTools = new Map<string, ToolExecutionComponent>();
    const cwd = this.options.cwd ?? process.cwd();

    for (const msg of this.session.messages) {
      if (msg.role === "user") {
        const text = typeof msg.content === "string" ? msg.content : extractText(msg.content);
        if (text.trim()) container.addChild(new UserMessageComponent(text));
      } else if (msg.role === "assistant") {
        const assistant = msg as AssistantMessage;
        container.addChild(new AssistantMessageComponent(assistant));
        for (const content of assistant.content) {
          if (content.type === "toolCall") {
            const comp = new ToolExecutionComponent(content.name, content.id, content.arguments, undefined, undefined, this.tui, cwd);
            container.addChild(comp);
            pendingTools.set(content.id, comp);
          }
        }
      } else if (msg.role === "toolResult") {
        const tr = msg as ToolResultMessage;
        pendingTools.get(tr.toolCallId)?.updateResult(tr);
      } else if ((msg as any).role === "bashExecution") {
        const bash = msg as any;
        const comp = new BashExecutionComponent(bash.command, this.tui, bash.excludeFromContext);
        comp.appendOutput(bash.output);
        comp.setComplete(bash.exitCode, bash.cancelled ?? false);
        container.addChild(comp);
      }
      // unknown roles skipped (same as the raw renderer)
    }

    // Rich message components add OSC-133 prompt zones for pi's top-level
    // transcript. An embedded framed viewer must not forward those terminal
    // controls, but keeps all regular ANSI formatting intact.
    return container.render(width).map(line => line.replace(OSC133_PROMPT_MARKER, ""));
  }

  /** Build the pinned task-list panel lines, or [] when there's nothing to show.
   *  Mirrors pi-tasks' TaskWidget styling (✔/◼/◻ icons, summary line, blocked-by
   *  suffix, overflow) but colors/fonts from the viewer theme and a bounded height.
   *  The elapsed is taken frozen-aware from the snapshot (settled when idle), so
   *  the panel reflects the same pause behavior as the widget. */
  private taskPanelLines(width: number): string[] {
    const state = this.taskState;
    const th = this.theme;
    if (!state || state.tasks.length === 0) return [];

    const tasks = state.tasks;
    const done = tasks.filter(t => t.status === "completed").length;
    const inProg = tasks.filter(t => t.status === "in_progress").length;
    const open = tasks.filter(t => t.status === "pending").length;
    const parts = [
      done > 0 ? `${done} done` : undefined,
      inProg > 0 ? `${inProg} in progress` : undefined,
      open > 0 ? `${open} open` : undefined,
    ].filter(Boolean) as string[];
    const summary = `${tasks.length} tasks (${parts.join(", ")})`;

    // Header line + bounded list (overflow at the bottom, matching the widget).
    const MAX_ROWS = 6;
    const visible = tasks.length > MAX_ROWS ? tasks.slice(0, MAX_ROWS) : tasks;
    const hidden = tasks.length - visible.length;

    const lines: string[] = [th.fg("accent", `● ${summary}`)];
    const truncate = (s: string) => truncateToWidth(s, width);

    for (const t of visible) {
      let icon: string;
      if (t.active && state.busy) {
        // A live spinner for the task being worked right now.
        icon = th.fg("accent", "✳");
      } else if (t.status === "completed") {
        icon = th.fg("success", "✔");
      } else if (t.status === "in_progress") {
        icon = th.fg("accent", "◼");
      } else {
        icon = "◻";
      }

      const stats = t.inputTokens > 0 || t.outputTokens > 0 || t.elapsedMs > 0
        ? th.fg("dim", formatTaskElapsed(t.elapsedMs))
        : "";
      const agent = t.agentId ? th.fg("dim", ` (agent ${t.agentId.slice(0, 5)})`) : "";
      const label = t.active && state.busy && t.activeForm
        ? `${t.activeForm}…`
        : t.subject;
      const blockedSuffix = t.status === "pending" && t.blockedBy.length > 0
        ? th.fg("dim", ` › blocked by ${t.blockedBy.map(id => "#" + id).join(", ")}`)
        : "";
      lines.push(truncate(
        `  ${icon} ${th.fg("dim", "#" + t.id)} ${label}${agent}${stats}${blockedSuffix}`,
      ));
    }

    if (hidden > 0) {
      lines.push(th.fg("dim", `    … and ${hidden} more`));
    }
    return lines;
  }
}
