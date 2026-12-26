# Using dispatch mode

[Home](../README.md) · [简体中文](guide.zh.md) · [Configuration](configuration.md) · [Tool reference](tools.md)

## Try it in one session

1. Open **Dispatch** beside the message box. Turn on **Only for this session** first. This copies the current settings into the session and keeps later edits local.
2. Choose which tools the main agent can use. To let it browse source without editing files or running commands, enable `read`, `glob` and `grep`.
3. Select a default subagent model on the left. Choose **Follow parent model (default)** to use the main agent’s model.
4. Tell the main agent which files may change, how to verify the result and whether to wait for review before merging.

To pause dispatch, turn off **Enable dispatch mode**. **Only for this session** is a different switch. Turning it off and confirming clears the entire session snapshot and restores global defaults. Cancel or press `Esc` to keep the snapshot.

You can also edit global settings on the installed plugin’s page. When session storage is unavailable, only global settings are editable. An unknown tool origin does not affect permissions.

## Use different models for design and review

Open **Scenario & fallback routing** and add two scenarios. Describe when each applies, then choose a model and reasoning effort.

| Label | Example description |
| --- | --- |
| Visual design | Use for layout, color or motion. Skip changes that only affect logic. |
| Review | After implementation, reproduce the issue against the acceptance criteria and report any steps that still fail. |

The main agent sees the **description**. The label is for display only. The agent judges whether a scenario fits rather than matching keywords. An explicit model request in the current message takes priority. Otherwise, unmatched tasks use the default subagent. Changes apply to the next dispatch.

Each route has its own switch. An independent Agent Preset starts a fresh subagent without history, even when inheritance is on. Include the current goal in the task instead of saying “do what we discussed.”

Saving a custom scenario stores its description and label for this site only. Applying it leaves the model, effort and preset unchanged. Deleting the route keeps the copy; clearing site data removes it.

## Run long batches in the background

When work suits `orchestrate` batch processing and the host provides the official Job service, the main agent submits the whole batch to run in the background by default and immediately receives `jobId` and `batchId`, leaving you free to assign other work. Only when the main agent explicitly asks for foreground execution does it wait for the whole batch. If the host lacks this capability, the plugin explains why and runs in the foreground instead; it does not claim a task started in the background when it did not.

After the batch ends, ask the main agent to retrieve results by `batchId` in pages rather than judging everything from one oversized summary. When host storage is available, saved stage results survive partial failure, cancellation or interruption by restart, so finished work does not need to be redone. To stop a batch, ask the main agent to cancel the active Job for that batch in the current session; cancellation does not erase saved results. Without host storage, results live only in memory and are lost on restart. See [Batch options and result pickup](tools.md#batch-pipelines).

## Adjust checks and reuse

Open **Subagent behavior**. If you plan to iterate with the same subagent, check the idle timeout. It defaults to 5 minutes from the end of the last run. Setting it to `0` prevents future automatic archiving but does not restore archived subagents.

<details>
<summary>Example settings for a long task (not the defaults)</summary>

<img src="images/v2/behavior-en.png" width="500" alt="Prefer reuse, zero-minute archive timeout, checks every 240 seconds with unlimited notices">

This example checks every 240 seconds with unlimited notices. The defaults are 600 seconds and up to 3 notices per subagent.

</details>

Checks use deterministic zero-token scanning covering `delegate` tasks and still-running stages of official background Jobs, surfacing a 150-character excerpt and the last 7 tool calls without interrupting the subagent. When the main agent is busy, notices piggyback via host `agent.inject` (`next-step` single-slot overwrite) with zero extra turns. The `stalled` threshold is decoupled from short intervals at `180s`, and outputs of 120+ characters receive a `75s` delivery-tail grace window.

Reading and summarizing logs does not call a model. The main agent’s response and any corrective messages can incur costs. The cache sample in the panel does not establish a provider’s cache lifetime.

## Prompts & Deliveries sidebar

In v2.1.0, the independent `orchestrator-digest` component adds a **Prompts & Deliveries** tab in the right sidebar by default. It displays three filtered views: user prompts with main replies, completed `delegate` deliveries with replies (including `omitClosingText` pairing), and completed `orchestrate` batch deliveries. Enable or disable it independently on the DSH Plugins page; entry guidance is also available under **More**.

## Read subagent details

Hover over a subagent in the session status panel. Check the final outcome first, then the retry history and reuse status.

<p align="center">
  <img src="images/v2/child-en.png" width="290" alt="Completed task with one PI_AI_ERROR retry, a worktree ready for review, and hover tooltip showing the full status">
</p>

- **Completed** means the task ultimately succeeded. The last failure describes an earlier attempt.
- **Retries 1 / 1** means the single configured same-model retry was used after `PI_AI_ERROR`, with no model switch.
- **Worktree: Ready for review** means the isolated worktree still holds unmerged changes waiting for the main agent to inspect or merge. (When a subagent is no longer eligible for reuse, the card shows a `retired` reuse status instead.)

Narrow panels prioritize the model name and reasoning effort. Hover over a shortened value to see it in full.

<details>
<summary>Where do I set retries and backup models?</summary>

Open **Scenario & fallback routing → Default fallback**. Same-model retries and model switching have separate switches.

<img src="images/v2/retry-en.png" width="700" alt="Same-model retries limited to one, model fallback disabled">

Authentication failures, context overflow, content refusal and explicit cancellation do not trigger automatic retries or model changes.

</details>

## Send work back to the original subagent

| Current state | What to ask the main agent |
| --- | --- |
| Running | “Add one constraint: keep the existing keyboard controls.” |
| Delivered but not merged | “Inspect the diff and ask the original subagent to add the missing validation.” |
| Merged with a `synced` worktree | “If the original subagent is still eligible, have it add regression tests.” |
| Batch finished, worktree awaiting review | “Page through the saved results by batch ID. Ask the current agent for each incomplete item to finish it.” |
| Archived or retired | “Start a new delegation with the previous commit and outstanding acceptance criteria.” |

`synced` describes the worktree at merge time. The plugin checks it again before waking the subagent. If it has uncommitted changes or unmerged commits, inspect the diff before cleaning up.

Each item keeps its agent across stages by default. Set `reuse: false` on a stage to start a new agent for that item. While idle, use `delegate_status(action: "edit")` to adjust `writeScope`, `isolation` (`auto`/`worktree`/`shared`), or `description`, then `send_message` to continue or retry; if a closing reply appears truncated, inspect it via `delegate_status(action: "result", childId, turn?)`. Each stage keeps its own [saved result](tools.md).

When no more revisions are needed, ask the main agent to clean up the retained worktree. To delete it after every merge, enable **More → Delete worktree automatically after merge**. [See merge and cleanup options](tools.md#worktree-management)

## Project and community

[Glossary (Chinese)](GLOSSARY.md) · [Releases](https://github.com/SShiRkiT/dsh-orchestrator/releases) · [Support](https://github.com/SShiRkiT/dsh-orchestrator/blob/main/.github/SUPPORT.md) · [Contributing](https://github.com/SShiRkiT/dsh-orchestrator/blob/main/.github/CONTRIBUTING.md)

[Code of conduct](https://github.com/SShiRkiT/dsh-orchestrator/blob/main/.github/CODE_OF_CONDUCT.md) · [Security](https://github.com/SShiRkiT/dsh-orchestrator/blob/main/.github/SECURITY.md) · [Accessibility](https://github.com/SShiRkiT/dsh-orchestrator/blob/main/.github/ACCESSIBILITY.md) · [MIT](../LICENSE) © 2026 [SShiRkiT](https://github.com/SShiRkiT)
