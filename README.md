<div align="center">

*Start from 28th October*

<div align="center">

# DSH-Orchestrator  

###### Supported Languages :
## English | [简体中文](README.zh.md)
</div>

#### **Main-agent model plans, subagent models execute in isolation — the Dispatch · Supervise · Coordinate · Aggregate orchestrator plugin for DeepSeek Harness**

![dsh-orchestrator pixel-art cover](docs/images/hero-banner.png)

[![version](https://img.shields.io/github/v/release/SShiRkiT/dsh-orchestrator?label=version&color=4176E6&style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator/releases/latest)
[![dsh-plugin](https://img.shields.io/badge/DeepSeek%20Harness-dsh--plugin-4176E6?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![platform](https://img.shields.io/badge/platform-Web%20GUI%20%7C%20Desktop-5c6bc0?style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator)
[![node](https://img.shields.io/badge/node-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![module](https://img.shields.io/badge/module-ESM-F7DF1E?style=flat-square&logo=javascript&logoColor=black)](package.json)
[![license](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/SShiRkiT/dsh-orchestrator?style=flat-square&logo=github)](https://github.com/SShiRkiT/dsh-orchestrator/stargazers)
[![npm](https://img.shields.io/npm/v/@sshirkit/dsh-orchestrator?color=cb3837)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)
[![npm downloads](https://img.shields.io/npm/d18m/@sshirkit/dsh-orchestrator?style=flat-square&label=downloads)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)

 [What It Adds](#what-it-adds) · [Core Advantages](#seven-core-advantages) · [Tool Reference](#tool-reference) · [Installation & Compatibility](#installation--requirements) · [Panel & Configuration](#dispatch-panel--configuration) · [Contributing](#contributing--community)

</div>

**dsh-orchestrator** is a main/subagent orchestration plugin for local DeepSeek Harness (DSH) engineering sessions: hard guardrails keep the **main agent** focused on understanding requirements, breaking down tasks, overseeing progress, and final review, while **subagents** handle concrete implementation in parallel and in isolation.

---

 https://github.com/user-attachments/assets/f540b545-c697-4bbc-abb2-d55f74041172

> [▶ Watch Bilibili Version. Really appreciate if hit a like button, if possible ヽ(・∀・)](https://www.bilibili.com/video/BV1b7yBznEM9/)

---

<div align="center">

# What It Adds



It works smoothly alongside DSH's built-in collaboration tools and fills four practical gaps in intensive development:
</div>

**Keep the main model thinking, not doing chores**
> Hides and blocks file and terminal tools on the main agent so your flagship model doesn't drift into reading code or editing files directly.

**Isolated workspaces for every write task — merge only after review**
> Write tasks run in parallel inside separate temporary Git working directories by default, leaving your active checkout untouched and never merging into your main branch without approval.

**Background check-ins during work, explicit review at handoff**
> Periodically watches running subagents in the background so stuck or drifting work can be nudged back on track via `send_message`.
> At handoff, use `worktree_manage` to review changes before deciding whether to merge or discard an isolated Worktree.

**One-shot parallel batches and multi-step pipelines**
> Run repetitive batches or multi-step pipelines without writing custom scripts — list the items and stages to advance automatically up to your concurrency cap, with single-item failures isolated.

---

<div align="center">

# Seven Core Advantages

</div>

### 1. Dispatch Mode Panel: Keep the Main Model Thinking, Not Doing Chores

![Dispatch Mode Panel](docs/images/dispatch-panel-en.png)

- Configure the default subagent and scenario routes on the left. Open **Settings** beside **Subagent behavior** for reuse and check-ins. Select main-agent tools on the right and toggle main-agent collaboration under **More**.
- This plugin puts a double lock on the main model — tools it shouldn't touch are both hidden and blocked, keeping it focused on planning, delegation, tracking, and review.

  **Hands-on work goes to subagents by default. Flip the master switch off anytime to restore DSH to normal without restarting the session.**
  - Allows 8 base tools by default, excluding `compress`
    > `delegate`, `orchestrate`, `delegate_status`, `worktree_manage`, `send_message`, `interrupt_agent`, `todo_write`, `ask_user_question`
  - Automatically allows native Agent Teams task-board tools (`team_task_*`) when enabled;
  - All other file, search, and terminal tools are hidden by default and can be toggled live in the right-hand panel.

 ## <div align="center"> <p style="color: #C6FFD5"> Disabling a tool also disables its schema injection <br>so the main agent never even sees the disabled tools<br> _~~and saves a few tokens~~_</div>




### 2. Custom Scenario Model Routing Workbench

**Custom scenario model routing workbench**: **Enable custom scenario model routing** in the middle-left pairs a toggle with a clickable summary bar that opens the master-detail workbench dialog:
  - Offers **6 built-in presets** and custom scenarios (up to **64 routes**), with per-route overrides for model, reasoning effort, and Agent Preset;
  - Each complete route has three columns: model (with a PTC badge when applicable), reasoning effort, and scenario label. The editor always shows the label on the right. Presets have automatic read-only labels. Custom labels are editable and default to **Custom label** in the summary when blank. Labels never enter the prompt;
  - Only custom routes show **Saved scenarios**. **Save custom scenario** stores only the description and label. Click **Apply scenario** below it and select a saved item to fill those fields in the current route. The model, reasoning effort, and Agent Preset stay unchanged. A route without a model remains a draft;
  - Copies live in this client's local storage for the current origin. They survive route deletion and session resets. Clearing site data removes them. They are not shared across devices or origins;
  - When enabled, the plugin automatically injects the routing table into the main agent's system prompt before each delegation:
    - A scenario route is used only when the main agent judges that the task matches; otherwise the default subagent settings apply;
    - Explicit instructions in the current user message still take precedence.

> _Saved as global plugin settings shared across all workspaces by default; turn on **Only for this session** to switch to independent session settings_

![Custom Scenario Model Routing Workbench](docs/images/scenario-routing-dialog-en.png)

> You can also specify a subagent model for a turn or workspace in your prompt / `AGENTS.md`

---

### 3. Dedicated Isolated Directory per Task — Merge Only When Satisfied

When multiple subagents edit code at once, the biggest risk is overwriting each other or messing up your active workspace.
Inside a Git repo, the plugin spins up a separate temporary working directory for each write task by default.
Finished work is never merged into your main branch behind your back — you or the main model inspect the changes first, then explicitly merge or discard them.

> Managed via `worktree_manage` to list, inspect diffs, merge (`merge` / `squash` / `ff-only`), discard, or prune;
> Choose automatic isolation, strict isolation, or a shared workspace. A successful merge removes the isolated directory and branch by default. Even if you keep them with `deleteAfterMerge: false`, the old Worktree stays locked. A message alone cannot resume work there.

---

### 4. Coordinate Write Scopes Before Work Starts

In non-Git workspaces and shared mode, the plugin coordinates declared write scopes before a task starts. Each writable subagent declares its `writeScope`. The plugin rejects overlapping claims on the same physical paths. A write lease coordinates declared scopes only. Review deliverables separately after the task ends.

> Use `delegate_status` to see direct delegates' execution and lease states and any Worktrees awaiting review.

---

### 5. Scheduled Background Check-Ins

On long-running tasks, a subagent may occasionally get stuck in an error loop, wander into the wrong directory, or go off on a tangent.
The plugin checks running subagents' activity logs in the background at your configured interval and folds recent progress into a short report for the main model to decide on — nudging drifting workers right back on track via `send_message`.

> Reading logs and summarizing progress spends zero model quota; a small amount of main-model quota is only used when waking the main model to review or steer;
> Steer via `send_message` or stop via `interrupt_agent`; check-in interval, notice cap, and "Unlimited checks" are all adjustable live in the panel, alongside silent Todo list restoration.

![Example inspection notice and correction](docs/images/patrol-notice.png)

---

### 6. Seamless Hot Reloads, Honest Cold-Restart Reconciliation

When the plugin hot-reloads, running subagents stay connected and background check-ins continue. If you fully quit and reopen DSH, the plugin reconciles recorded Worktree, dispatch, and write lease states against the host. It releases leases for workers confirmed to have stopped and keeps protection when their status is uncertain.

> Uses the host's built-in storage for recovery, falling back to in-memory mode when storage is unavailable.
> After a full restart, the plugin does not automatically resume interrupted tasks.

---

### 7. Batch Jobs and Multi-Step Pipelines — List It and Let It Run

For repetitive or multi-step jobs like "inspect → edit → verify across 20 files," you don't need to dispatch tasks one by one. Just provide the item list and stage sequence, and the plugin moves them forward within your concurrency limit: once an item finishes step 1 it jumps straight into step 2 without waiting on slower items, one failure never cancels the rest, and each step can enforce a strict output format.

> Powered by `orchestrate`, supporting 1–64 items × 1–8 stages and 1–16 concurrent workers (default 4), with optional per-stage JSON format checks; in isolated mode each item gets its own working directory reused across stages, excluded from background check-ins.

To explicitly select a model for a stage, pass `provider` and `model` together in that `stages` entry, with optional `reasoning_effort`. Each stage chooses one whole route: **stage override > top-level batch override > panel default worker route**. Routes are never combined, and reasoning effort is not inherited from a fallback route. The panel default is required only when a stage needs it; if it is missing, the batch starts no workers.

---

<div align="center">

# Tool Reference

</div>

The plugin exposes 4 orchestration and review tools exclusively to the main agent (hidden from subagents):

| Tool | What It Does | Common Parameters | Good to Know |
| --- | --- | --- | --- |
| `delegate` | Async dispatch with optional reuse by default | `prompt`, `description`, `writeScope` (required for writes), `readOnly`, `isolation`, `allowNewReason`, `cwd`, `provider` + `model`, optional `team_task_id` | Only `strict` returns `delegate-reuse-required` and `details.candidates` when compatible children exist. To start a new child anyway, supply a nonblank `allowNewReason`. Running delegates receive background check-ins. |
| `orchestrate` | Parallel batch & multi-stage pipelines | `items` (1–64), `stages` (1–8, optional `schema`), `maxConcurrency` (1–16, default 4), `writeScope`, `readOnly`, `isolation`, `cwd`, optional top-level `team_task_id`; `provider` + `model` with optional `reasoning_effort` at the top level or per stage | Route priority: stage override > batch override > panel default. Items advance independently, reuse their own isolated directory, and run synchronously without background check-ins |
| `delegate_status` | Query direct delegates or edit the next turn for an inactive direct delegate | `action` (`query` by default, `summary`, or `edit`), `childId` (required for `edit`), `includeCompleted` (query/summary default `true`), `limit` (1–64, default 20), `writeScope` / `readOnly` (**edit-only**, at least one for `edit`; omit both for `query`/`summary`) | `query` shows execution, lease, and Worktree states. `edit` saves `pendingNextTurn`. Use `send_message` to apply it and wake the same child. |
| `worktree_manage` | Manage or switch Worktrees | `action` (`list`/`inspect`/`merge`/`discard`/`prune`/`recheckout`), `worktreeId` / `childId`, `strategy` (`merge`/`squash`/`ff-only`), `autoStageDirty`, `deleteAfterMerge`, `force`, `dryRun` | `inspect` shows the live diff, commits, and dirty state, including untracked paths. Merge conflicts preserve the Worktree for review. `recheckout` accepts only `childId` as its target. |

In v1.0.4, call `delegate_status` with `{"action":"summary","limit":5}` for a read-only delivery report. Counts cover all retained delegates under the calling root before the display limit applies. Each batch stage counts once. Use `childId` to retrieve a specific delegate even after 64 others have started. A review entry identifies its Worktree, a merged entry includes the recorded merge commit, and an uncertain wakeup identifies the action to check before retrying. An accepted wakeup awaiting a run is listed separately.

`writeScope` and `readOnly` are only for `edit`; omit both for `query` / `summary`. An explicit `query` / `summary` that accidentally includes boolean `readOnly` and/or empty `writeScope: []` ignores those fields, adds a notice at the top of the result, and lists them in `details.ignoredParams`; it neither changes configuration nor filters by `readOnly`. Passing edit-only fields without an explicit `action`, with nonempty `writeScope`, or with invalid types is rejected with guidance to remove them or use `action: "edit"` with `childId`.

**Continuing after a merge:** Verify that the original Worktree was merged and the direct, non-batch child is still loaded, settled, and idle, with no write lease, pending messages, or outstanding deliveries. Call `worktree_manage` with `{"action":"recheckout","childId":"CHILD_ID"}`. The plugin creates a new Worktree from the current source branch and switches the host working directory. The old tree stays locked with its commit history intact. The child does not wake automatically. Start a new delegate if the tree was discarded, the child was unloaded, the policy is `independent`, or the host cannot switch and verify the directory.

After switching or when reusing an unlocked idle child, call `delegate_status` with `action: "edit"` if the write scope or read-only setting needs to change, then use `send_message`. Before delivery, the plugin calls `replaceOwnerLease` to atomically replace the lease. A conflict prevents delivery, and a confirmed rejection rolls back the swap and restores the pending settings. If delivery is uncertain, the plugin keeps the new lease protection and blocks duplicate wakeups.

**When a handoff ends the turn:** With dispatch on and collaboration off, a successful `delegate` activation or `send_message` handoff ends the main agent's turn normally after the entire tool batch finishes. If some calls fail, the plugin sends a correction notice where supported. Otherwise, check the results and handle only failed calls. Without host support for `concludeTurn`, the plugin asks the agent to wait in its prompt and cannot guarantee an automatic stop.

`readOnly` is available when **Enable the read-only parameter** is on for the current session. The same setting applies when editing the next turn to be read-only. With the option off, pass `isolation: "shared"` for read-only research, include the required `writeScope`, and explicitly tell the subagent to leave files untouched.

When native Agent Teams is on for the host's root session and dispatch mode permits `team_task_create` in that session, the main agent can create a shared goal before dispatching complex work. Pass the returned `id` as `team_task_id`; subagents (every stage in `orchestrate`) can read the goal with `team_task_get` when available. Keep the task prompt self-contained: the shared goal is a reference, not a substitute for dispatch or write leases.

---

<div align="center">

# Installation & Requirements

</div>

| Item | Requirement |
| --- | --- |
| **Host environment** | DeepSeek Harness Desktop / Web GUI |
| **Host version** | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` (starting at `alpha.1`), or any `0.3.x` release, including prereleases |
| **Node.js** | `>= 22` (bundled with the DSH Desktop runtime) |
| **Plugin architecture** | Cordis backend service patch (`cordis.patch.yml`) + Web GUI client extension (`lib/client.js`) |
| **UI language** | Bilingual auto-switching (`zh-CN` / `en-US`) |

<div align="center">

# Version Compatibility

</div>

| npm Package | Plugin Version | Supported DSH Host | Notes |
| --- | --- | --- | --- |
| `@sshirkit/dsh-orchestrator` | `v1.2.1` | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` (starting at `alpha.1`), `>=0.3.0-0 <0.4.0-0` | DSH accepts stable and prerelease `0.3.x` versions, including `0.3.0-rc.1` and RCs of later patches. |
| `@sshirkit/dsh-orchestrator` | `v1.1.5` through `v1.2.0` | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` (starting at `alpha.1`), `0.3.0-alpha.1` | One package detects the tool registry and model catalog APIs independently. No manual switch is required. |
| `@sshirkit/dsh-orchestrator` | `v1.0.0` through `v1.1.4` | `>=0.2.2-rc.2 <0.2.3-0` | Verified through `0.2.2-rc.5`. Upgrade the plugin when moving to the newer DSH prereleases listed above. |
| `dsh-orchestrator` (earlier unscoped package) | `v0.8.0` – `v0.8.2` | **DSH `<= 0.2.2-rc.1`** | Stay on `v0.8.2` if you cannot upgrade the host yet. |

Tool registration and filtering in `v1.1.5` were tested against the npm modules for DSH `0.2.2-rc.5`, `0.2.3-alpha.1` through `alpha.4`, and `0.3.0-alpha.1`. The tool registry changed in `0.2.3-alpha.3`, one release before the model catalog moved in `alpha.4`. Tests covered native tools and PTC bindings on all three versions of the new registry. These were module tests, not full desktop sessions.

`wait_agent` remains off by default. Completion events and background supervision replace blocking polls. Enable it in the panel only if needed.

<div align="center">

# Installation

</div>

**Option 1: DSH GUI**

Open the DSH Plugins page, choose **Add Plugin → Install Third-Party Plugin**, and enter any of the following valid specifiers (the first URL or npm package name is recommended):

```text
https://github.com/SShiRkiT/dsh-orchestrator
github:SShiRkiT/dsh-orchestrator#main
@sshirkit/dsh-orchestrator
```

**Option 2: CLI**

```bash
# Install from GitHub
dsh plugin --profile desktop add https://github.com/SShiRkiT/dsh-orchestrator
# Or install from npm
dsh plugin --profile desktop add @sshirkit/dsh-orchestrator
```

> If the **Dispatch** panel does not appear on the right of the composer after first install or a client update, fully quit and restart DSH.

---

<div align="center">

# Dispatch Panel & Configuration

</div>

## Right-Side Composer "Dispatch" Panel

The bilingual panel follows DSH's locale, is `734px` wide with a `500px` left column split into three sections, and provides live controls without a restart:

- **Enable dispatch mode** toggles the main-agent whitelist gate for open conversations.
- **Default subagent model / Reasoning effort / Agent Preset** form a compact `3:2:3` row at the top left. The model supports keyword search, and Agent Presets come from the host's `agentPresets.list`; leaving the preset empty inherits the main agent's preset, allowing combinations such as a regular main agent with PTC subagents. Changes apply from the next dispatch unless a task or stage overrides them. DSH's native model selector manages the main-agent model.
- **Enable custom scenario model routing** sits in the middle of the left column. Click the summary to open the editor. The left pane lists models and scenario labels. On the right, choose one of 6 built-in presets or enter a custom description, then set the model, reasoning effort and Agent Preset. You can configure up to 64 routes. Global mode shares routes across workspaces; session mode isolates them by session. When enabled, the table is injected into the main agent's system prompt before each delegation; the main agent decides whether a scenario applies, unmatched tasks use the default subagent settings, and explicit instructions in the current user message still take precedence.
- Open **Subagent behavior → Settings** at the bottom left. The dialog shows the current reuse policy. Click the row to expand or collapse the three options. The archive timeout is in minutes; 0 disables automatic archiving. Independent dispatch locks this field. The check interval and count have separate rows. Turning on unlimited checks displays **Unlimited** in the count field. Turning it off restores the previous count. The dialog also controls history inheritance, the read-only parameter, and peer consultation.
- The **right-hand `Allowed Tools` checklist** lets you search, select tools, reset the list, and show tool origins. Known third-party registration metadata helps identify more origins, but coverage is not exhaustive. Missing metadata or conflicting owners across scopes leave the origin unknown without affecting permissions.

**Only for this session** at the top right applies to the entire panel. Turning it on saves a snapshot, and subsequent edits stay in this session. The snapshot covers dispatch, main-agent collaboration, reuse policy, idle timeout, isolation, history inheritance, read-only parameters, peer consultation, worker routes and presets, scenario routing, supervision, and the tool whitelist. It excludes `mainRoute`. Complete older snapshots receive missing policy defaults on read without rewriting disk records. Missing `workerAgentPreset` defaults to an empty string and missing `delegateInheritContextEnabled` stays off. Whitelist-only records still inherit global defaults.

Session mode leaves global settings intact, and custom scenario routes inherit the global table when there is no session override. Turning **Only for this session** off opens a confirmation dialog: only confirmation discards and clears all independent settings for this session and restores inheritance from global defaults. **Cancel** or `Esc` leaves session settings unchanged. If session storage is unavailable, the switch is disabled and explicit global editing is still available.

**More** includes the main-agent collaboration switch (experimental). The following notes cover worktree isolation and related switches in **Subagent behavior**:

- **Enable Git Worktree isolation by default** (`worktreeIsolationEnabled`, defaults to `true`) controls isolation for Git write tasks using `isolation: "auto"`.
- **Inherit main-session history for new delegate subagents** (`delegateInheritContextEnabled`): Off by default; applies to the next new delegate subagent and copies completed turns only (the task prompt carries the current turn). Native subagent_fork does not support forking main-session context after changing the subagent model or Agent Preset (this plugin restores cross-model switching at creation, while an independent Agent Preset still falls back to spawn without history). Combined with main/subagent tool-table changes and any model switch, main-agent KV cache is guaranteed to miss—use sparingly with large contexts. An unsupported host rejects creation; turn this off to retry. With **Only for this session** off, edits change global defaults across workspaces; with it on, edits stay in the current session snapshot. Reusing a subagent through `send_message` and running `orchestrate` are unaffected. On the first turn there are no completed turns to copy. Inherited history is sent to the selected subagent model or provider and adds input token cost. Native tool visibility and authorization rules remain in force.
- **Enable the read-only parameter** (`readOnlyEnabled`, defaults to `false`) controls whether `delegate` and `orchestrate` expose and accept `readOnly`. With it off, the model is directed to use `isolation: "shared"` for read-only research that needs no isolation. If you enable it, we recommend also enabling **Allow peer consultation**.
- **Allow peer consultation** (`peerReadOnlyConsultEnabled`, defaults to `false`) lets sibling subagents in one session share a read-file index and consult each other via `send_message`. The index contains only paths and locations, but updated summaries and replies can add context tokens. The main agent filters recognized peer consultation relays.

When the composer is centered on the new-session screen (the Hero layout), the Dispatch panel respects the viewport's safe edges and can open above or below the button to avoid being clipped by the top navigation bar.

## Inline Plugin Settings Page

In DSH's **Plugins → Installed plugins**, click the `@sshirkit/dsh-orchestrator` card or the `orchestrator` row below it to edit global dispatch settings inline. Edits here sync with the composer's Dispatch panel in real time.

## Three-Tier Description Mode

The Dispatch panel, the **Subagent behavior** and **More** dialogs, and the plugin settings page share one description mode. It also applies to the reuse policies and idle archive timeout. The default is **Minimal**:

- **Minimal** hides static descriptions and `?` buttons while keeping every control, count, and live alert;
- **Tooltip** shows a `?` beside titles on hover or focus, and `Esc` closes only the tooltip, not the panel;
- **Expanded** keeps descriptions visible below titles and options, split into one sentence per line at Chinese and English periods and semicolons so long hints are easy to scan.

The choice is stored in the browser's `localStorage`, survives reloads, and updates other open surfaces live.

## Configuration Reference

The user-configurable fields below are `volatile` (no restart required: execution gates reread per call, tool surfaces update on the next request, and worker routes apply on the next dispatch):

| Field | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch for dispatch mode. Turning it off restores the native host tool surface; `delegate` / `orchestrate` stay disabled and bound supervision-turn hard locks still take priority. |
| `worktreeIsolationEnabled` | `true` | Controls whether `isolation: "auto"` creates isolated Worktrees for Git write tasks. Non-Git workspaces use shared mode with write leases. |
| `delegateInheritContextEnabled` | `false` | Off by default; applies to the next new delegate subagent and copies completed turns only (the task prompt carries the current turn). Native subagent_fork does not support forking main-session context after changing the subagent model or Agent Preset (this plugin restores cross-model switching at creation, while an independent Agent Preset still falls back to spawn without history). Combined with main/subagent tool-table changes and any model switch, main-agent KV cache is guaranteed to miss—use sparingly with large contexts. An unsupported host rejects creation; turn this off to retry. Session snapshots can override the global default. |
| `readOnlyEnabled` | `false` | Enables `readOnly` for `delegate` and `orchestrate`. When off, both tools hide and reject the argument, and the model is prompted to use the shared workspace for read-only research. |
| `peerReadOnlyConsultEnabled` | `false` | Lets sibling subagents in one session share a read-file index and consult each other via `send_message`. |
| `childReusePolicy` | `adaptive` | `adaptive` allows reuse for related work or a fresh start. `strict` requires reuse only for safe, idle direct children with a compatible route, preset, isolation mode, and directory. `independent` blocks manual wakeups of settled delegates. All three policies exclude archived children and preserve messages to running children and automatic retries. |
| `childIdleTimeoutMinutes` | `0` | A positive integer (up to 525600) archives a child when that many minutes have elapsed since its last run ended. History, deliveries, and worktrees remain available, but manual wakeups, next-turn edits, and `recheckout` are blocked. `0` stops new archives. Increasing or disabling the timeout never restores archived children. The timer only approximates the provider’s prompt cache TTL and does not detect cache hits. |
| `mainAgentCollaborationEnabled` | `false` | Main-agent collaboration (in testing). Delegation stays preferred, but handoffs no longer automatically end the turn. The default list adds file, search, and command tools. Custom lists take precedence, and write conflict checks and host permissions still apply. |
| `allowedTools` | Unset (8 base tools; plus 4 registered native Team tools when `allowAgentTeam: true`) | Explicit main-agent tool whitelist. An explicit array (including `[]`) **replaces** the defaults rather than appending. The panel's `Allowed Tools` checklist updates this field when **Only for this session** is off. |
| `allowAgentTeam` | `true` | Controls only the main agent's access to native task-board tools (`team_task_*`) in dispatch mode; it does not switch host Agent Teams on or off. `false` overrides the session and global whitelists. When the root session has native Agent Teams on and its whitelist permits `team_task_create`, the main agent can create a shared goal and pass its ID as optional `team_task_id` for subagents to read. |
| `workerProvider` | `""` | Default worker route provider. When no explicit override applies, both this and `workerModel` are required; there is no fallback to the main model. |
| `workerModel` | `""` | Default worker route model; same requirement as above. |
| `workerReasoningEffort` | `""` | Default worker reasoning effort; leave empty to let the chosen worker model use its own default. |
| `workerAgentPreset` | `""` | Default subagent Agent Preset ID; empty inherits the main agent's preset. Scenario routes and per-call `delegate` / `orchestrate` `agent_preset` can override it; `"inherit"` / `"__inherit__"` force inheritance. An independent preset makes `delegate` use `spawn` without history. |
| `scenarioRoutingEnabled` | `false` | Enables global custom scenario model routing for subagents across all workspaces; session settings override it when **Only for this session** is on. |
| `scenarioRoutingEntries` | `[]` | Global custom scenario routing table (up to 64 entries, each containing `scenario`, `provider`, `model`, and optional `reasoningEffort`, `agentPreset`, `scenarioLabel`). `scenarioLabel` is display-only. Empty `agentPreset` follows the default subagent preset; `"__inherit__"` forces the main agent's preset. |
| `superviseEnabled` | `true` | Master switch for background sidecar supervision (in the host plugin settings card). |
| `superviseIntervalSeconds` | `600` | Sidecar supervision interval in seconds (`10–86400`); changes apply immediately to running workers. |
| `superviseMaxNoticesPerChild` | `3` | Maximum supervision notices per subagent (`0–20`). When unlimited checks are off, `0` disables supervision. |
| `superviseUnlimited` | `false` | Ignores `superviseMaxNoticesPerChild` (including `0`) and continues checking at each interval until the worker stops, delivers, or ends. |
| `superviseNotifyOnNoProgress` | `false` | Whether to notify even when a worker's log shows no new activity (in the host plugin settings card; effectively always on when `superviseUnlimited` is enabled). |
| `restoreTodoOnSupervision` | `true` | Silently restores Todo UI state via `todo/write` from an eligible snapshot during supervision, with no model history entry and zero token cost (in the host plugin settings card). |

> Note: The config schema also includes `toolCatalog`, an **internal read-only runtime mirror** published automatically by the plugin so the Web panel can render the host's complete registered tool list — no manual editing is needed. The main-agent model is managed directly by DSH's native model selector.

---

<div align="center">

# Contributing & Community

</div>

The Chinese README is maintained first, and this English version is kept in sync. These documents cover terminology, contribution workflows, and support channels:

- Project glossary [`GLOSSARY.md`](docs/GLOSSARY.md)
- Release notes [`docs/releases/`](docs/releases/)
- Contribution guide [`.github/CONTRIBUTING.md`](.github/CONTRIBUTING.md)
- Code of conduct [`.github/CODE_OF_CONDUCT.md`](.github/CODE_OF_CONDUCT.md)
- Security policy and private vulnerability reporting [`.github/SECURITY.md`](.github/SECURITY.md)
- Support and help [`.github/SUPPORT.md`](.github/SUPPORT.md)
- Accessibility statement [`.github/ACCESSIBILITY.md`](.github/ACCESSIBILITY.md)

<div align="center">

# License

</div>

[MIT](LICENSE) © 2026 [SShiRkiT](https://github.com/SShiRkiT)
