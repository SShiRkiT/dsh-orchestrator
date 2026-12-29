# Dispatch configuration

[Home](../README.md) · [简体中文](configuration.zh.md) · [Guide](guide.md) · [Tool arguments](tools.md)

These are the **27 global plugin settings**. **Only for this session** overrides the **24 session panel settings** locally without changing global defaults. Choose the main agent’s model in DSH. The right-sidebar component **Prompts & Deliveries** (`orchestrator-digest`) is enabled or disabled independently on the DSH Plugins page.

## Main agent tools

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Enables dispatch. Turning it off restores normal tools and disables new delegations and batches. |
| `allowedTools` | Unset | An explicit array replaces the default list. `[]` clears it. |
| `mainAgentCollaborationEnabled` | `false` | Lets the main agent join execution within its permissions. May increase calls and write conflicts. |
| `immediateConfigApply` | `false` | Off waits until the current turn ends to refresh prompts and tool schemas (preserving prompt cache); on refreshes immediately and injects a next-step notice. |

The default list contains these ten tools, plus any registered `team_task_*` tools (native Team tools are controlled by DSH’s official Team switcher and `allowedTools`; the legacy `allowAgentTeam` gate key is retired).

| Purpose | Tools |
| --- | --- |
| Dispatch and review | `delegate`, `orchestrate`, `delegate_status`, `worktree_manage` |
| Worktree navigation | `enter_worktree`, `exit_worktree` |
| Communication and planning | `send_message`, `interrupt_agent`, `todo_write`, `ask_user_question` |

The tool list updates on the next model request. Permissions are checked again at execution. Native `subagent` is omitted from the default allowlist rather than hard-blocked by a default blocklist, keeping compatibility with other plugins that use `subagent`. With collaboration off, successful handoffs remind the main agent to wait for a notification.

## Subagents and directories

| Key | Default | Effect |
| --- | --- | --- |
| `childReusePolicy` | `adaptive` | Reuse when appropriate. Alternatives: `strict` and `independent`. |
| `childIdleTimeoutMinutes` | `5` | Archive after 0–525600 idle minutes. `0` stops new automatic archiving. |
| `worktreeIsolationEnabled` | `true` | Use separate worktrees for Git writes in automatic mode. |
| `deleteWorktreeAfterMerge` | `false` | Keep the directory and branch after merging. An explicit `deleteAfterMerge` takes priority. |
| `delegateInheritContextEnabled` | `false` | Copy parent history recorded before dispatch into newly delegated tasks (includes completed steps of the current turn on DSH 0.4.0-alpha.2+). |
| `peerReadOnlyConsultEnabled` | `false` | Allow sibling subagents to share an index of file locations and consult one another. |

`strict` prioritizes idle subagents with compatible routes, presets and working environments. `independent` prevents manual reactivation after settlement while letting you send updates to running tasks. Changing policy or extending the timeout does not restore archived subagents.

The `readOnly` parameter is always available on dispatch tools in v2.1.0 (the retired `readOnlyEnabled` key in legacy stored configs is silently ignored). Pass `readOnly: true` explicitly with an omitted or empty `writeScope`; it takes no write lease and creates no worktree. This declaration operates at the plugin governance layer rather than as a physical read-only mount, file attribute or OS ACL.

History inheritance sends parent history recorded before dispatch (excluding the currently executing step) to the subagent’s model provider and may increase input costs. An independent Agent Preset skips inheritance. If the host lacks `fork`, turn inheritance off and retry. This setting does not affect `send_message` or `orchestrate`.

## Models and scenarios

| Key | Default | Effect |
| --- | --- | --- |
| `workerReasoningEffort` | `""` | Reasoning effort applied to the official DSH default subagent route. Blank uses the selected model’s default effort. |
| `workerAgentPreset` | `""` | Blank inherits the main agent’s preset. |
| `scenarioRoutingEntries` | `[]` | Up to 64 routes, each with its own switch. |
| `scenarioRoutingEnabled` | `false` | Legacy aggregate flag. The panel updates it from enabled entries on save. |

Each entry requires `scenario`, `provider` and `model`. `scenarioLabel` is display-only. Optional fields include `enabled`, `reasoningEffort`, `agentPreset` and `fallbackRoutes`. A blank scenario preset uses the subagent default. `__inherit__` selects the main agent’s preset instead.

## Recovery

| Key | Default | Effect |
| --- | --- | --- |
| `autoRetryEnabled` | `true` | Retry transient failures such as stream interruptions and timeouts that DSH did not resolve. |
| `autoRetryMaxAttempts` | `2` | The panel offers 1–3 retries. Set `0` in configuration to disable plugin retries. |
| `workerFallbackEnabled` | `false` | Enable configured recovery routes. The main agent can select a model independently. |
| `workerFallbackMode` | `manual` | `manual` lets the main agent choose. `auto` switches after a turn ends with an eligible error. |
| `workerFallbackRoutes` | `[]` | Ordered choices with `provider`, `model` and optional `reasoningEffort`. |

Omit `fallbackRoutes` on a scenario to inherit the default list. Use `[]` for no fallback or a nonempty list to replace the defaults entirely. Ad hoc routes without a bound scenario have no fallback list. A retry does not guarantee a change of provider account.

## Background checks

| Key | Default | Effect |
| --- | --- | --- |
| `superviseEnabled` | `true` | Check delegated tasks. |
| `superviseIntervalSeconds` | `600` | Interval in seconds, 10–86400. |
| `superviseMaxNoticesPerChild` | `3` | Allow 0–20 notices per subagent. In limited mode, `0` disables checks. |
| `superviseUnlimited` | `false` | Ignore the limit until the task ends and report even without progress. |
| `superviseReasoningSummaryEnabled` | `false` | Include live subagent thinking excerpts in checks and `delegate_status`. |
| `superviseReasoningSummaryMaxTokens` | `200` | Thinking excerpt token cap estimated at worst-case tokenization (1 CJK/non-ASCII char ≈ 2 tokens, 3 ASCII letters/digits ≈ 1 token, punctuation ≈ 1 token). Thinking excerpt only, range 1–2000. |
| `superviseNotifyOnNoProgress` | `false` | Send a notice even without new activity. |
| `restoreTodoOnSupervision` | `true` | Restore the task list from a valid snapshot without adding to model history. |

Checks use deterministic zero-token scanning (150-character excerpt and last 7 tool calls). Live thinking excerpts are off by default and use a separate worst-case token budget. When the main agent is busy, notices piggyback via host `agent.inject` (`next-step` single-slot overwrite) with zero extra turns. The `stalled` floor is decoupled from short intervals at `180s` (explicit `stalledAfterMs` takes priority), and outputs of 120+ characters receive a `75s` delivery-tail grace window. Display mode (minimal, tooltips or expanded help) is a local browser preference.
