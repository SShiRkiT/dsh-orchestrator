<div align="center">

*Start from 28th October*

# DSH-Orchestrator

###### Supported Languages :

## English | [简体中文](README.zh.md)

#### The main agent plans, subagents work in isolation — Dispatch · Supervise · Coordinate · Aggregate for DeepSeek Harness

![DSH-Orchestrator pixel-art cover](docs/images/hero-banner.png)

[![version](https://img.shields.io/github/v/release/SShiRkiT/dsh-orchestrator?label=version&color=4176E6&style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator/releases/latest)
[![dsh-plugin](https://img.shields.io/badge/DeepSeek%20Harness-dsh--plugin-4176E6?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![platform](https://img.shields.io/badge/platform-Web%20GUI%20%7C%20Desktop-5c6bc0?style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator)
[![node](https://img.shields.io/badge/node-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![module](https://img.shields.io/badge/module-ESM-F7DF1E?style=flat-square&logo=javascript&logoColor=black)](package.json)
[![license](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/SShiRkiT/dsh-orchestrator?style=flat-square&logo=github)](https://github.com/SShiRkiT/dsh-orchestrator/stargazers)
[![npm](https://img.shields.io/npm/v/@sshirkit/dsh-orchestrator?color=cb3837&style=flat-square)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)
[![npm downloads](https://img.shields.io/npm/d18m/@sshirkit/dsh-orchestrator?style=flat-square&label=downloads)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)

[Feature overview](#feature-overview) · [Features in detail](#features-in-detail) · [Installation](#installation) · [Plugin settings](#plugin-settings)

</div>

**dsh-orchestrator** lets several models work together in one DeepSeek Harness (DSH) session. The **main agent** breaks down the request and reviews the results. **Subagents** work in parallel in separate directories, so the main agent can merge one change and send another back for revision.

---

https://github.com/user-attachments/assets/f540b545-c697-4bbc-abb2-d55f74041172

> [▶ Watch on Bilibili. If you enjoyed the demo, a like would be much appreciated ヽ(・∀・)](https://www.bilibili.com/video/BV1b7yBznEM9/)

---

<div align="center">

## Feature overview

</div>

| Feature | What it does |
| --- | --- |
| [Main agent tool permissions](#main-agent-tool-permissions) | Reserve the main model for planning and review, with optional access to source files and search. |
| [Model routing by task](#model-routing-by-task) | Use different models and presets for design, implementation and review. |
| [Background checks and feedback](#background-checks-and-feedback) | Spot a task going off track and redirect the subagent while it works. |
| Prompts & Deliveries sidebar | Review user prompts, completed `delegate` deliveries and finished `orchestrate` batches in a dedicated right-sidebar tab. |
| [Shared directory checks](#shared-directory-checks) | Catch overlapping write requests before a second task starts. |
| [Git worktree isolation and reuse](#git-worktree-isolation-and-reuse) | Review changes separately and bring the same subagent back after a merge. |
| [Reloads and restarts](#reloads-and-restarts) | Keep monitoring through a plugin reload and check interrupted tasks after a restart. |
| [Batch pipelines](#batch-pipelines) | Run the same stages across many items without waiting for the slowest one at each step. |

<div align="center">

## Features in detail

</div>

### Main agent tool permissions

In dispatch mode, subagents handle file access, source searches and shell commands by default. The plugin omits those tool definitions from the main model’s requests and rejects direct calls to tools outside its allowlist.

![Dispatch panel with subagent settings on the left and Allowed Tools for the main agent on the right](docs/images/v2/dispatch-en.png)

The **Allowed Tools** panel controls how much work the main agent can do itself. For instance, it can read and search the source without permission to edit files or run commands. Turning off dispatch mode restores normal tool access in the same session.

Dispatch mode is on by default. The [main agent allowlist](docs/configuration.md#main-agent-tools) starts with 10 core tools plus registered team task board tools.

### Model routing by task

The model that works best for visual design may not be the one you want reviewing code. Each scenario can have its own model, reasoning effort and Agent Preset. The main agent chooses a scenario by its description. An explicit model request in the current message takes priority.

<p align="center">
  <img src="docs/images/v2/scenario-en.png" width="680" alt="The Testing & acceptance verification preset scenario uses GPT-6.3 Astra with the ptc preset and a custom fallback">
</p>

The six built-in scenarios include debugging, documentation and testing. The `Testing & acceptance verification` scenario above pairs `GPT-6.3 Astra` with the `ptc` preset and a custom fallback to `Gemini 4 Neon`.

Scenario routes start disabled. Enable them individually in [Models and scenarios](docs/configuration.md#models-and-scenarios). Unmatched tasks use the default subagent model, which syncs with DSH and follows the parent model when left blank.

For a broken stream or timeout, the plugin retries up to twice on the same model by default. Switching models is optional. With [model fallback](docs/configuration.md#recovery) enabled, each scenario can inherit the default backup list, use its own list or disable fallback.

### Background checks and feedback

A subagent can get stuck repeating a command or spend time investigating something outside the assignment. By default, the plugin runs deterministic zero-token checks every 600 seconds (up to 3 notices per subagent), surfacing a 150-character excerpt and the last 7 tool calls. See [background check settings](docs/configuration.md#background-checks).

The main agent can send a correction or stop the task. Reading and summarizing logs requires no model calls. The main agent’s assessment and reply can incur model costs.

> <details open>
> <summary>In practice: by the fifth check, the UI test was already done</summary>
>
> The task had been running for about 30 minutes, with 15 more tool calls since the previous check. The subagent had finished measuring a popover and moved on to an unrelated configuration change.
>
> ![The fifth check reports 15 additional tool calls and a task still in progress](docs/images/v2/patrol-en.png)
>
> The main agent asked it to stop investigating, clean up the test environment and report what it had and hadn’t verified.
>
> ![The main agent sends a correction and receives a delivery confirmation](docs/images/v2/correction-en.png)
>
> </details>

### Shared directory checks

In a shared directory or a project without Git, subagents declare the paths they plan to change in `writeScope`. If two requests overlap, the plugin rejects the second request before the task starts.

The main agent can extend a running task’s write scope. The plugin checks lease conflicts. DSH controls file access and sandbox approval.

### Git worktree isolation and reuse

In a Git repository, each write task gets its own worktree by default. Two subagents can edit the same file and keep both versions for review. **Finishing a task does not merge it.** The main agent can inspect the diff, merge the change, request a revision or discard it. A merge conflict leaves the worktree intact.

For individual delegations, the plugin keeps the worktree after a merge by default. If the original subagent is still available, it can pick up where it left off to add tests or make another change.

By default, the plugin reuses subagents as needed and archives them after 5 idle minutes. [Subagents and directories](docs/configuration.md#subagents-and-directories) covers the idle timeout and worktree cleanup options.

> <details open>
> <summary>In practice: what happens to a worktree after a merge?</summary>
>
> The changes from `wt-fa4a58e6` are now on the main branch. The merge receipt shows `deleteAfterMerge: false`, so the directory stays in place.
>
> ![Successful merge with the original worktree directory retained](docs/images/v2/merge-en.png)
>
> The same worktree now appears as `synced`. It matched the main branch at merge time. That status says nothing about whether the subagent is still running.
>
> ![The worktree list shows two synced worktrees after the merge](docs/images/v2/synced-en.png)
>
> Before waking the subagent, the plugin updates a clean worktree to the latest mainline commit. It stops if it finds uncommitted changes or unmerged commits, leaving the work intact.
>
> </details>

### Reloads and restarts

Running subagents stay connected through a plugin reload, and background checks continue. After a full DSH restart, the plugin checks delegations and worktrees against stored records. It releases a write claim only after confirming that the subagent has stopped.

If host storage is unavailable, records live only in memory. **A full restart does not resume interrupted work automatically.**

### Batch pipelines

When many items need the same checks, edits and reviews, `orchestrate` can assign a different model and output format to each stage. Items progress independently. In isolation mode, each item keeps its own worktree across stages; after the whole batch ends, eligible successful stages can also be reused under controls. See [Batch options and result pickup](docs/tools.md#batch-pipelines).

```mermaid
flowchart LR
  A[File A] --> B[Check] --> C[Edit] --> D[Review]
  E[File B] --> F[Check] --> G[Edit] --> H[Review]
```

Edits on file A can start while file B is still under inspection. A failure on one item does not block the rest. Results come back in the original order.

Each batch supports up to 64 items and 8 stages. Concurrency defaults to 3 and can go up to 16. [Batch options and example](docs/tools.md#batch-pipelines)

<div align="center">

## Installation

</div>

> [!IMPORTANT]
> **Starting with v2.1.0, this plugin targets DSH `>=0.4.0-alpha.1 <0.5.0-0`** and Node.js 22 or later.

<details>
<summary>View plugin and DSH version compatibility</summary>

| Plugin | DSH range |
| --- | --- |
| v2.1.0 | `>=0.4.0-alpha.1 <0.5.0-0` |
| v2.0.0–v2.0.4 | `>=0.3.0-rc.1 <0.4.0-0` |
| v1.2.1–v1.2.3 | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` from `alpha.1`, `>=0.3.0-0 <0.4.0-0` |
| v1.1.5–v1.2.0 | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` from `alpha.1`, `0.3.0-alpha.1` |
| v1.0.0–v1.1.4 | `>=0.2.2-rc.2 <0.2.3-0` |
| v0.8.0–v0.8.2 | `<=0.2.2-rc.1`, legacy package `dsh-orchestrator` |

</details>

### Option 1: DSH GUI

Open the DSH Plugins page and choose **Add Plugin → Install Third-Party Plugin**. Enter one of the following identifiers. The GitHub URL or npm package name is recommended.

```text
https://github.com/SShiRkiT/dsh-orchestrator
github:SShiRkiT/dsh-orchestrator#main
@sshirkit/dsh-orchestrator
```

### Option 2: CLI

`--profile` selects the DSH configuration where the plugin will be installed. Choose `desktop` or `web`, or substitute your custom profile name. Pick GitHub or npm and **run just one command**.

**Desktop (`desktop`)**

```bash
# Install from GitHub
dsh plugin --profile desktop add https://github.com/SShiRkiT/dsh-orchestrator
```

```bash
# Or install from npm
dsh plugin --profile desktop add @sshirkit/dsh-orchestrator
```

**Web GUI (`web`)**

```bash
# Install from GitHub
dsh plugin --profile web add https://github.com/SShiRkiT/dsh-orchestrator
```

```bash
# Or install from npm
dsh plugin --profile web add @sshirkit/dsh-orchestrator
```

> If **Dispatch** is missing on the right of the composer after installation or a client update, check the installation profile, quit DSH completely and restart it.

When upgrading from v1.x, an existing DSH default subagent model takes priority. Otherwise, the plugin tries to migrate the previous provider and model pair. [Upgrade notes and troubleshooting](docs/compatibility.md#upgrade-from-v1x)

## Plugin settings

The dispatch panel edits global settings by default. **Only for this session** saves a separate copy for the current session. Turning it off and confirming deletes the copy and restores global settings for that session.

[All 25 settings and defaults](docs/configuration.md) · [Dispatch panel guide](docs/guide.md) · Independent right-sidebar component **Prompts & Deliveries** (`orchestrator-digest`) can be toggled on the DSH Plugins page.

## Star History

[![Star History Chart](https://api.star-history.com/chart?repos=sshirkit/dsh-orchestrator&type=date&legend=top-left)](https://www.star-history.com/?repos=sshirkit%2Fdsh-orchestrator&type=date&legend=top-left)
