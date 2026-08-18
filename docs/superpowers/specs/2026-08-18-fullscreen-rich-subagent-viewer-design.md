# Fullscreen + Rich-Rendered Subagent Viewer — Design

**Date:** 2026-08-18
**Repo:** `camr0/pi-subagents` (fork of `tintinweb/pi-subagents`, based on upstream `master` @ `v0.17.1`)
**Status:** Approved (self-approved per user delegation, after thorough review)

## Goal

Make the subagent conversation viewer render like the main pi TUI — fullscreen by default, with markdown and truncated/collapsible tool-call boxes — instead of the current small (90%×70%), raw-text overlay. Behavior is exposed as settings so it is tunable and upstream-mergeable.

## Background

The conversation viewer (`src/ui/conversation-viewer.ts`) is launched as a pi-TUI overlay from two places:
- `src/index.ts` — `/agents` → "Running agents" → view (function `viewAgentConversation`)
- `src/ui/fleet-list.ts` — FleetView list → Enter on an agent

Both hardcode `overlayOptions: { anchor: "center", width: "90%", maxHeight: "70%" }`, and the viewer caps its internal viewport with `VIEWPORT_HEIGHT_PCT = 70`. The content is rendered as raw text via `wrapTextWithAnsi`, so markdown and tool-call formatting are lost.

pi already exports the main TUI's message components from `@earendil-works/pi-coding-agent` (`AssistantMessageComponent`, `UserMessageComponent`, `ToolExecutionComponent`, `BashExecutionComponent`, `getMarkdownTheme`), and the subagent session's `messages` are the same `AgentMessage[]` (`UserMessage | AssistantMessage | ToolResultMessage | BashExecutionMessage`) the main TUI renders. The main TUI's `renderSessionItems` loop is the template to replicate.

## Scope

**In scope:**
1. Configurable viewer width/height (percent), default fullscreen (100 × 100).
2. Configurable rich rendering (on by default), with the existing raw renderer kept as an off-switch fallback.
3. Settings surfaced in `/agents → Settings` and persisted in the existing global/project `subagents.json`.

**Out of scope:**
- Tool-box expand/collapse interaction inside the viewer (boxes render in their default collapsed/truncated form, matching the current "no interaction" behavior).
- Per-agent viewer-size overrides.
- Upstream PR (deferred; the fork is structured to make it easy later).

## Settings

Three new fields on `SubagentsSettings` (global `~/.pi/agent/subagents.json`, project `<cwd>/.pi/subagents.json`):

| Field | Type | Default | Clamp | Meaning |
|---|---|---|---|---|
| `viewerWidthPct` | number | `100` | 30–100 | overlay width % |
| `viewerHeightPct` | number | `100` | 30–100 | overlay height % (and the viewer's internal viewport cap) |
| `richViewer` | boolean | `true` | — | use rich components; `false` = raw-text renderer |

- `sanitize()` clamps numeric fields to [30, 100] and drops non-integers; `richViewer` is a plain boolean.
- The compile-time completeness guard in `snapshotSettings()` forces all three to be mirrored there.
- `NUMERIC_IDS` gains `viewerWidthPct` and `viewerHeightPct` so the settings menu routes them through the typed-numeric prompt.

## Architecture

### A. Configurable size
- Remove `VIEWPORT_HEIGHT_PCT` constant. `ConversationViewer` gains an options bag `{ viewerHeightPct?: number; rich?: boolean; cwd?: string }` (component defaults stay `70` / `false` / `process.cwd()` so existing callers/tests are unchanged).
- `viewportHeight()` uses `options.viewerHeightPct` instead of the constant.
- Both launch sites build `overlayOptions` from the loaded settings (`viewerWidthPct`, `viewerHeightPct`).

### B. Rich rendering
- `ConversationViewer.render()` routes content through either the existing raw `buildContentLines()` (when `rich` is false) or a new `buildRichContent()` (when true). The surrounding chrome (header, footer, scroll windowing) is unchanged — `buildRichContent()` returns the same `string[]` the windowing logic slices.
- `buildRichContent(width)` mirrors the main TUI's `renderSessionItems`, building a `Container` per render:
  - `user` → `UserMessageComponent(extractText(msg.content))`
  - `assistant` → `AssistantMessageComponent(msg)` (markdown + thinking), plus one `ToolExecutionComponent(name, id, args, undefined, this.tui, cwd)` per `toolCall` content item
  - `toolResult` → `pendingTools.get(msg.toolCallId)?.updateResult(msg)`
  - `bashExecution` → `BashExecutionComponent(command, this.tui)` + `appendOutput(output)` + `setComplete(exitCode, cancelled)`
  - unknown roles → skipped
- `ToolExecutionComponent` tolerates `toolDefinition === undefined` (generic collapsible box). `cwd` defaults to `process.cwd()` (the main-session cwd; worktree agents are an accepted edge case for now).
- Thinking blocks now render (dim/italic) inside `AssistantMessageComponent`, consistent with the main chat.

### Data flow
1. Settings load → `applySettings` → in-memory getters (`getViewerWidthPct()`, `getViewerHeightPct()`, `getRichViewer()`) and their setters.
2. Setters propagate to `FleetList` via new methods so the fleet-viewer path stays in sync.
3. On viewer open, both launch sites read the getters and pass `{ viewerHeightPct, rich }` (and `cwd`) to `ConversationViewer`, and build `overlayOptions` from width/height.

## Files

- `src/settings.ts` — add 3 fields + `SettingsAppliers` setters + `sanitize()` clamping + `applySettings()` lines.
- `src/ui/conversation-viewer.ts` — options bag, `viewportHeight()` from option, `buildRichContent()`, import pi components.
- `src/index.ts` — in-memory getters/setters + propagation to FleetList, appliers wiring, `snapshotSettings()`, `NUMERIC_IDS`, `buildItems()`, `applyValue()`, numeric-prompt `current`/`label` chain, `viewAgentConversation` overlay options + options pass-through.
- `src/ui/fleet-list.ts` — store viewer settings, `setViewerWidthPct`/`setViewerHeightPct`/`setRichViewer`, use them in its viewer-open path.
- `README.md` — document the three settings.
- `docs/superpowers/specs/…` + `docs/superpowers/plans/…` — process docs.

## Error handling & fallbacks

- Unknown message roles skipped (existing behavior).
- `toolDefinition === undefined` → generic tool box (component's built-in fallback).
- `richViewer: false` → byte-for-byte the current raw renderer (no regression possible).
- Malformed/out-of-range settings → `sanitize()` clamps/drops (existing mechanism).

## Testing

- **Unit (TDD):** `settings.test.ts` — sanitize clamps `viewerWidthPct`/`viewerHeightPct` to [30,100], rejects non-integers, `richViewer` boolean accepted; appliers wiring.
- **Unit:** `conversation-viewer.test.ts` — raw path unchanged (existing tests green); a new test asserts `viewerHeightPct` changes the rendered content height (via `mockTui(rows)`).
- **Typecheck:** `npm run typecheck`.
- **Full suite:** `npm test` (vitest), including existing e2e suites.
- **Manual:** `/reload` in pi, open a subagent → verify fullscreen, markdown, collapsible tool boxes; toggle `richViewer` off → raw fallback; shrink terminal → clamps.

## Fork & install mechanics

1. Fork `tintinweb/pi-subagents` → `camr0/pi-subagents` (done; `upstream` remote set).
2. Branch `feat/fullscreen-rich-viewer`.
3. Swap install source: `~/.pi/agent/settings.json` `npm:@tintinweb/pi-subagents` → `git:github.com/camr0/pi-subagents@<commit>`.
4. Record fork + pinned commit in `~/src/pi-setup/packages.json`.
