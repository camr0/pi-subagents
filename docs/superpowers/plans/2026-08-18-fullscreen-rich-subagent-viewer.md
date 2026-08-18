# Fullscreen + Rich Subagent Viewer — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the subagent conversation viewer fullscreen by default and render markdown + truncated/collapsible tool-call boxes like the main pi TUI, behind three new settings (`viewerWidthPct`, `viewerHeightPct`, `richViewer`).

**Architecture:** Extend the existing settings system (schema → sanitize → appliers → `/agents → Settings` menu) with three fields; thread them to the two viewer launch sites (`src/index.ts`, `src/ui/fleet-list.ts`); and add a rich-rendering path to `ConversationViewer` that reuses pi's exported message components (`AssistantMessageComponent`, `UserMessageComponent`, `ToolExecutionComponent`, `BashExecutionComponent`) while keeping the existing raw renderer as a fallback.

**Tech Stack:** TypeScript (tsc), pi-coding-agent / pi-tui / pi-ai (peer deps), vitest.

## Global Constraints

- Fork is based on upstream `master` @ `v0.17.1`; do not rebase mid-feature.
- Viewer size bounds: `MIN_VIEWER_PCT = 30`, `MAX_VIEWER_PCT = 100` (clamp, don't drop).
- Component defaults keep current behavior: `ConversationViewer` options default `viewerHeightPct = 70`, `rich = false`, `cwd = process.cwd()`.
- Setting defaults (in `index.ts` state): `viewerWidthPct = 100`, `viewerHeightPct = 100`, `richViewer = true`.
- The raw renderer (`buildContentLines`) must remain byte-identical when `rich` is false.
- Typecheck must stay green (`npm run typecheck`); `snapshotSettings()` has a compile-time completeness guard — every new `SubagentsSettings` key MUST be mirrored there.

---

### Task 0: Install deps in the fork

**Files:** none (environment)

- [ ] **Step 1: Install dependencies**

Run: `cd ~/Git/pi-subagents && npm ci`
Expected: exits 0; `node_modules/` populated including peer deps `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`.

- [ ] **Step 2: Baseline typecheck + test**

Run: `npm run typecheck && npm test -- --run`
Expected: both pass (this is the untouched upstream baseline).

---

### Task 1: Settings schema, sanitize, appliers

**Files:**
- Modify: `src/settings.ts`
- Test: `test/settings.test.ts`

**Interfaces:**
- Produces exported `MIN_VIEWER_PCT`, `MAX_VIEWER_PCT` (constants), new `SubagentsSettings` fields, and `SettingsAppliers` setters.

- [ ] **Step 1: Write failing tests** (add to `test/settings.test.ts`)

```ts
import { MIN_VIEWER_PCT, MAX_VIEWER_PCT } from "../src/settings.js";

describe("viewer settings sanitization", () => {
  it("accepts in-range viewer width/height and richViewer", async () => {
    writeProject({ viewerWidthPct: 90, viewerHeightPct: 80, richViewer: false });
    const s = loadSettings(projectDir);
    expect(s.viewerWidthPct).toBe(90);
    expect(s.viewerHeightPct).toBe(80);
    expect(s.richViewer).toBe(false);
  });

  it("clamps out-of-range viewer percentages", async () => {
    writeProject({ viewerWidthPct: 500, viewerHeightPct: 5 });
    const s = loadSettings(projectDir);
    expect(s.viewerWidthPct).toBe(MAX_VIEWER_PCT);
    expect(s.viewerHeightPct).toBe(MIN_VIEWER_PCT);
  });

  it("drops non-integer percentages", async () => {
    writeProject({ viewerWidthPct: 85.5, viewerHeightPct: "100" });
    const s = loadSettings(projectDir);
    expect(s.viewerWidthPct).toBeUndefined();
    expect(s.viewerHeightPct).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run tests to see them fail**

Run: `npx vitest run test/settings.test.ts`
Expected: FAIL — `MIN_VIEWER_PCT`/`MAX_VIEWER_PCT` not exported; fields not sanitized.

- [ ] **Step 3: Implement** in `src/settings.ts`

Add constants next to the other ceilings:

```ts
// Viewer overlay size bounds — percentage of the terminal; 100 = fullscreen.
// Clamped (not dropped) so a hand-edited extreme still yields a usable window.
export const MIN_VIEWER_PCT = 30;
export const MAX_VIEWER_PCT = 100;
```

Add fields to `SubagentsSettings` (after `widgetMode`):

```ts
  /**
   * Overlay width for the subagent conversation viewer, as a percentage of the
   * terminal width. 100 = fullscreen. Clamped to [MIN_VIEWER_PCT, MAX_VIEWER_PCT].
   * Defaults to 100 (set in index.ts in-memory state).
   */
  viewerWidthPct?: number;
  /**
   * Overlay height for the subagent conversation viewer, as a percentage of the
   * terminal height. Also caps the viewer's internal content viewport so chrome
   * never clips. 100 = fullscreen. Clamped to [MIN_VIEWER_PCT, MAX_VIEWER_PCT].
   * Defaults to 100.
   */
  viewerHeightPct?: number;
  /**
   * Render subagent conversations with pi's rich message components (markdown +
   * truncated/collapsible tool-call boxes) instead of raw text. Defaults to true.
   * Set false for the legacy raw-text renderer.
   */
  richViewer?: boolean;
```

Add to `SettingsAppliers`:

```ts
  setViewerWidthPct: (n: number) => void;
  setViewerHeightPct: (n: number) => void;
  setRichViewer: (b: boolean) => void;
```

Add to `sanitize()` (after the `widgetMode` block):

```ts
  if (Number.isInteger(r.viewerWidthPct)) {
    out.viewerWidthPct = Math.min(MAX_VIEWER_PCT, Math.max(MIN_VIEWER_PCT, r.viewerWidthPct as number));
  }
  if (Number.isInteger(r.viewerHeightPct)) {
    out.viewerHeightPct = Math.min(MAX_VIEWER_PCT, Math.max(MIN_VIEWER_PCT, r.viewerHeightPct as number));
  }
  if (typeof r.richViewer === "boolean") {
    out.richViewer = r.richViewer;
  }
```

Add to `applySettings()` (after the `widgetMode` line):

```ts
  if (typeof s.viewerWidthPct === "number") appliers.setViewerWidthPct(s.viewerWidthPct);
  if (typeof s.viewerHeightPct === "number") appliers.setViewerHeightPct(s.viewerHeightPct);
  if (typeof s.richViewer === "boolean") appliers.setRichViewer(s.richViewer);
```

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run test/settings.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/settings.ts test/settings.test.ts
git commit -m "feat(settings): add viewer width/height/rich settings with clamping"
```

---

### Task 2: In-memory state + appliers + snapshot + numeric ids

**Files:**
- Modify: `src/index.ts`
- Modify: `src/ui/fleet-list.ts` (fields + setters only — the viewer-open path is Task 5)

**Interfaces:**
- Produces getters/setters `getViewerWidthPct()`, `getViewerHeightPct()`, `getRichViewer()` and their `set*` counterparts (consumed by Tasks 3 and 5).

- [ ] **Step 1a: Add `fleet-list.ts` fields + setters** (so `index.ts` can propagate settings; place fields near the other private state, setters near `setEnabled`):

```ts
  private viewerWidthPct = 100;
  private viewerHeightPct = 100;
  private richViewer = true;
```

```ts
  setViewerWidthPct(n: number): void { this.viewerWidthPct = n; }
  setViewerHeightPct(n: number): void { this.viewerHeightPct = n; }
  setRichViewer(b: boolean): void { this.richViewer = b; }
```

- [ ] **Step 1b: Add state + getters/setters in `index.ts`** (after `setFleetViewEnabled`, ~line 948)

```ts
  // Viewer overlay size + rendering mode. Defaults: fullscreen + rich.
  let viewerWidthPct = 100;
  let viewerHeightPct = 100;
  let richViewer = true;
  function getViewerWidthPct(): number { return viewerWidthPct; }
  function getViewerHeightPct(): number { return viewerHeightPct; }
  function getRichViewer(): boolean { return richViewer; }
  function setViewerWidthPct(n: number): void { viewerWidthPct = n; fleet.setViewerWidthPct(n); }
  function setViewerHeightPct(n: number): void { viewerHeightPct = n; fleet.setViewerHeightPct(n); }
  function setRichViewer(b: boolean): void { richViewer = b; fleet.setRichViewer(b); }
```

- [ ] **Step 2: Update the import from `./settings.js`** to include the constants:

Change the existing import (line 33) to also pull `MIN_VIEWER_PCT, MAX_VIEWER_PCT`.

- [ ] **Step 3: Wire appliers** (in the `applySettings` appliers object, ~line 1193):

```ts
      setViewerWidthPct,
      setViewerHeightPct,
      setRichViewer,
```

- [ ] **Step 4: Mirror in `snapshotSettings()`** (after `fleetView: isFleetViewEnabled(),`):

```ts
      viewerWidthPct: getViewerWidthPct(),
      viewerHeightPct: getViewerHeightPct(),
      richViewer: getRichViewer(),
```

- [ ] **Step 5: Extend `NUMERIC_IDS`**:

```ts
const NUMERIC_IDS = new Set(["maxConcurrent", "defaultMaxTurns", "graceTurns", "maxSubagentDepth", "viewerWidthPct", "viewerHeightPct"]);
```

- [ ] **Step 6: Typecheck**

Run: `npm run typecheck`
Expected: PASS. (The `_NoMissingSettingsKeys` guard now passes because the three new keys are mirrored.)

- [ ] **Step 7: Commit**

```bash
git add src/index.ts
git commit -m "feat: thread viewer settings into in-memory state"
```

---

### Task 3: Settings menu items + applyValue + numeric prompt

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Add menu items** to `buildItems()` (after the `fleetView` item):

```ts
        {
          id: "viewerWidthPct",
          label: "Viewer width",
          description: "Conversation viewer width % of terminal (30-100, 100 = fullscreen)",
          currentValue: String(getViewerWidthPct()),
          values: [String(getViewerWidthPct())],
        },
        {
          id: "viewerHeightPct",
          label: "Viewer height",
          description: "Conversation viewer height % of terminal (30-100, 100 = fullscreen)",
          currentValue: String(getViewerHeightPct()),
          values: [String(getViewerHeightPct())],
        },
        {
          id: "richViewer",
          label: "Rich viewer",
          description: "Render conversations with markdown + tool-call boxes (off = raw text)",
          currentValue: getRichViewer() ? "on" : "off",
          values: ["on", "off"],
        },
```

- [ ] **Step 2: Add `applyValue` branches** (before the closing brace of `applyValue`):

```ts
      } else if (id === "viewerWidthPct") {
        const n = Math.min(MAX_VIEWER_PCT, Math.max(MIN_VIEWER_PCT, parseInt(value, 10)));
        setViewerWidthPct(n);
        notifyApplied(ctx, `Viewer width set to ${n}%`);
      } else if (id === "viewerHeightPct") {
        const n = Math.min(MAX_VIEWER_PCT, Math.max(MIN_VIEWER_PCT, parseInt(value, 10)));
        setViewerHeightPct(n);
        notifyApplied(ctx, `Viewer height set to ${n}%`);
      } else if (id === "richViewer") {
        const enabled = value === "on";
        setRichViewer(enabled);
        notifyApplied(ctx, `Rich viewer ${enabled ? "enabled" : "disabled"}`);
      }
```

- [ ] **Step 3: Extend the numeric-prompt `current`/`label` chains** (in `showSettings`):

```ts
      const current = result === "maxConcurrent"
        ? String(manager.getMaxConcurrent())
        : result === "defaultMaxTurns"
          ? String(getDefaultMaxTurns() ?? 0)
          : result === "maxSubagentDepth"
            ? String(getMaxSubagentDepth())
            : result === "viewerWidthPct"
              ? String(getViewerWidthPct())
              : result === "viewerHeightPct"
                ? String(getViewerHeightPct())
                : String(getGraceTurns());

      const label = result === "maxConcurrent"
        ? "Max concurrency (1+)"
        : result === "defaultMaxTurns"
          ? "Default max turns (0 = unlimited)"
          : result === "maxSubagentDepth"
            ? "Nested depth (0/1 = nesting off)"
            : result === "viewerWidthPct"
              ? "Viewer width % (30-100)"
              : result === "viewerHeightPct"
                ? "Viewer height % (30-100)"
                : "Grace turns (1+)";
```

- [ ] **Step 4: Typecheck**

Run: `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/index.ts
git commit -m "feat: expose viewer settings in /agents settings menu"
```

---

### Task 4: ConversationViewer — options, viewport, rich rendering

**Files:**
- Modify: `src/ui/conversation-viewer.ts`

**Interfaces:**
- Produces `ConversationViewerOptions` (`{ viewerHeightPct?, rich?, cwd? }`) consumed by Task 5.

- [ ] **Step 1: Update imports**

Add to the `@earendil-works/pi-tui` import: `Container`. Add a new import:

```ts
import { AssistantMessageComponent, BashExecutionComponent, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
```

- [ ] **Step 2: Replace the constant with an options type**

Remove `export const VIEWPORT_HEIGHT_PCT = 70;` and add:

```ts
/** Options controlling how the conversation viewer renders. */
export interface ConversationViewerOptions {
  /** Overlay height as a percentage of terminal rows; also caps the content viewport. Default 70. */
  viewerHeightPct?: number;
  /** Render with pi's rich message components instead of raw text. Default false. */
  rich?: boolean;
  /** Working directory for tool/bash components in rich mode. Default process.cwd(). */
  cwd?: string;
}
```

- [ ] **Step 3: Add the constructor parameter**

After the existing `private onSteer?: (message: string) => void,` param, add:

```ts
    private options: ConversationViewerOptions = {},
  ) {
```

- [ ] **Step 4: Route content through a shared accessor**

Add a private method and update the two `buildContentLines` call sites:

```ts
  private contentLines(width: number): string[] {
    return this.options.rich ? this.buildRichContent(width) : this.buildContentLines(width);
  }
```

In `render()`, replace `const contentLines = this.buildContentLines(innerW);` with `const contentLines = this.contentLines(innerW);`.
In `handleInput()`, replace `const totalLines = this.buildContentLines(this.lastInnerW).length;` with `const totalLines = this.contentLines(this.lastInnerW).length;`.

- [ ] **Step 5: Use the option in `viewportHeight()`**

Replace the body:

```ts
  private viewportHeight(): number {
    const pct = this.options.viewerHeightPct ?? 70;
    const maxRows = Math.floor((this.tui.terminal.rows * pct) / 100);
    return Math.max(MIN_VIEWPORT, maxRows - this.chromeLines());
  }
```

- [ ] **Step 6: Add `buildRichContent`** (after `buildContentLines`):

```ts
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
      const role = (msg as { role?: string }).role;
      if (role === "user") {
        const text = extractText(msg.content);
        if (text.trim()) container.addChild(new UserMessageComponent(text));
      } else if (role === "assistant") {
        const assistant = msg as AssistantMessage;
        container.addChild(new AssistantMessageComponent(assistant));
        for (const content of assistant.content) {
          if (content.type === "toolCall") {
            const comp = new ToolExecutionComponent(content.name, content.id, content.arguments, undefined, undefined, this.tui, cwd);
            container.addChild(comp);
            pendingTools.set(content.id, comp);
          }
        }
      } else if (role === "toolResult") {
        const tr = msg as ToolResultMessage;
        pendingTools.get(tr.toolCallId)?.updateResult(tr);
      } else if (role === "bashExecution") {
        const bash = msg as { role: "bashExecution"; command: string; output: string; exitCode?: number; cancelled?: boolean; excludeFromContext?: boolean };
        const comp = new BashExecutionComponent(bash.command, this.tui, bash.excludeFromContext);
        comp.appendOutput(bash.output);
        comp.setComplete(bash.exitCode, bash.cancelled ?? false);
        container.addChild(comp);
      }
      // unknown roles skipped (same as the raw renderer)
    }

    return container.render(width);
  }
```

- [ ] **Step 7: Add a regression test** in `test/conversation-viewer.test.ts` (raw mode unchanged, height option affects viewport):

```ts
it("uses viewerHeightPct to size the content viewport", () => {
  const tui = mockTui(40, 80);
  const session = mockSession([{ role: "user", content: "hi", timestamp: 0 }]);
  const viewer = new ConversationViewer(tui, session, mockRecord(), undefined, ansiTheme(), () => {}, undefined, undefined, undefined, { viewerHeightPct: 100 });
  const lines = viewer.render(80);
  // chrome (6 lines) + content (1 user msg) is far short of 40, so the rendered
  // viewport is padded to 40 rows at 100% — vs ~28 rows at the default 70%.
  expect(lines.length).toBeGreaterThan(30);
});
```

- [ ] **Step 8: Typecheck + focused tests**

Run: `npm run typecheck && npx vitest run test/conversation-viewer.test.ts test/conversation-viewer-keybindings.test.ts`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add src/ui/conversation-viewer.ts test/conversation-viewer.test.ts
git commit -m "feat(viewer): options bag + rich rendering via pi message components"
```

---

### Task 5: Launch sites — index.ts + fleet-list.ts

**Files:**
- Modify: `src/index.ts` (function `viewAgentConversation`)
- Modify: `src/ui/fleet-list.ts`

- [ ] **Step 1: `viewAgentConversation`** — replace the import + overlay/constructor (around lines 2272–2293):

```ts
    const { ConversationViewer } = await import("./ui/conversation-viewer.js");
    const session = record.session;
    const activity = agentActivity.get(record.id);
    const heightPct = getViewerHeightPct();
    const widthPct = getViewerWidthPct();
    const rich = getRichViewer();

    await ctx.ui.custom<undefined>(
      (tui, theme, keybindings, done) => {
        return new ConversationViewer(tui, session, record, activity, theme, done, () => {
          if (manager.abort(record.id)) {
            ctx.ui.notify(`Stopped "${record.description}".`, "info");
          }
        }, keybindings, (message: string) => manager.steer(record.id, message), { viewerHeightPct: heightPct, rich });
      },
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: `${widthPct}%`, maxHeight: `${heightPct}%` },
      },
    );
```

- [ ] **Step 2: `fleet-list.ts`** — use the settings in the viewer-open path.

In the viewer-open path (currently imports `VIEWPORT_HEIGHT_PCT` and passes `{ anchor: "center", width: "90%", maxHeight: `${VIEWPORT_HEIGHT_PCT}%` }`), replace with settings-driven values and pass options to the constructor:

```ts
    const { ConversationViewer } = await import("./conversation-viewer.js");
    // …existing imports…
    void this.ui.custom<undefined>(
      (tui, theme, keybindings, done) => {
        this.viewerClose = () => done(undefined);
        return new ConversationViewer(
          tui, session, record, activity, theme, done,
          () => { if (this.manager.abort(record.id)) this.ui?.notify(`Stopped "${record.description}".`, "info"); },
          keybindings,
          (message: string) => this.manager.steer(record.id, message),
          { viewerHeightPct: this.viewerHeightPct, rich: this.richViewer },
        );
      },
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: `${this.viewerWidthPct}%`, maxHeight: `${this.viewerHeightPct}%` },
      },
    ).then(() => this.clearViewer(), () => this.clearViewer());
```

Remove the now-unused `VIEWPORT_HEIGHT_PCT` import from the top of `fleet-list.ts` (line 20).

- [ ] **Step 3: Typecheck + full suite**

Run: `npm run typecheck && npm test -- --run`
Expected: PASS (including `fleet-list.test.ts`).

- [ ] **Step 4: Commit**

```bash
git add src/index.ts src/ui/fleet-list.ts
git commit -m "feat: settings-driven fullscreen overlay at both viewer launch sites"
```

---

### Task 6: README + install + verify

**Files:**
- Modify: `README.md`
- Modify: `~/.pi/agent/settings.json`
- Modify: `~/src/pi-setup/packages.json`

- [ ] **Step 1: Document the three settings** in README (add a "Viewer settings" note under the existing settings section).

- [ ] **Step 2: Commit + push**

```bash
git add README.md
git commit -m "docs: document viewer size/rich settings"
git push -u origin feat/fullscreen-rich-viewer
```

- [ ] **Step 3: Get the branch commit sha** and swap the install source.

Record: `SHA=$(git rev-parse HEAD)`. Then edit `~/.pi/agent/settings.json`:

```json
    "git:github.com/camr0/pi-subagents@<SHA>",
```

replacing `"npm:@tintinweb/pi-subagents"`. Run `pi install` (or `/reload` / restart pi) to install from the fork.

- [ ] **Step 4: Record in pi-setup** — update `~/src/pi-setup/packages.json` entry for `pi-subagents` to `{ source: "git:github.com/camr0/pi-subagents", version: "0.17.1+fork", commit: "<SHA>", role: "…fullscreen + rich viewer fork" }` and commit.

- [ ] **Step 5: Manual verification** — in pi: `/reload`, open a subagent conversation, confirm fullscreen + markdown + collapsed tool boxes; toggle `richViewer` off → raw fallback; shrink terminal → clamps.
