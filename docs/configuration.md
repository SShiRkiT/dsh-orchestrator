# Dispatch configuration

[Home](../README.md) · [简体中文](configuration.zh.md) · [Guide](guide.md) · [Tool arguments](tools.md)

These are global plugin settings. **Only for this session** overrides panel settings locally without changing global defaults. Choose the main agent’s model in DSH.

## Main agent tools

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Enables dispatch. Turning it off restores normal tools and disables new delegations and batches. |
| `allowedTools` | Unset | An explicit array replaces the default list. `[]` clears it. |
| `mainAgentCollaborationEnabled` | `false` | Lets the main agent join execution within its permissions. May increase calls and write conflicts. |
| `allowAgentTeam` | `true` | Permits registered task board tools. Disabling overrides the allowlist without toggling DSH team mode. |

The default list contains these ten tools, plus registered `team_task_*` tools when `allowAgentTeam` permits them.

| Purpose | Tools |
| --- | --- |
| Dispatch and review | `delegate`, `orchestrate`, `delegate_status`, `worktree_manage` |
| Worktree navigation | `enter_worktree`, `exit_worktree` |
| Communication and planning | `send_message`, `interrupt_agent`, `todo_write`, `ask_user_question` |

The tool list updates on the next model request. Permissions are checked again at execution. `wait_agent` is not on the default list. With collaboration off, successful handoffs remind the main agent to wait for a notification. The reminder does not force the turn to end or guarantee compliance.

## Subagents and directories

| Key | Default | Effect |
| --- | --- | --- |
| `childReusePolicy` | `adaptive` | Reuse when appropriate. Alternatives: `strict` and `independent`. |
| `childIdleTimeoutMinutes` | `5` | Archive after 0–525600 idle minutes. `0` stops new automatic archiving. |
| `worktreeIsolationEnabled` | `true` | Use separate worktrees for Git writes in automatic mode. |
| `deleteWorktreeAfterMerge` | `false` | Keep the directory and branch after merging. An explicit `deleteAfterMerge` takes priority. |
| `readOnlyEnabled` | `true` | Expose `readOnly` on dispatch tools by default; setting it to `false` (globally or per session) hides and rejects the parameter. It provides a plugin governance declaration only, not physical read-only protection or an OS ACL. |
| `delegateInheritContextEnabled` | `false` | Copy completed main-session turns into newly delegated tasks. |
| `peerReadOnlyConsultEnabled` | `false` | Allow sibling subagents to share an index of file locations and consult one another. |

`strict` prioritizes idle subagents with compatible routes, presets and working environments. `independent` prevents manual reactivation after settlement but still lets you send updates to running tasks. Changing policy or extending the timeout does not restore archived subagents.

The read-only parameter is on by default: `readOnly: true` must be passed explicitly, may omit `writeScope` or pass an empty array, takes no write lease and creates no worktree, but cannot be combined with a nonempty `writeScope` or forced `worktree`. Explicitly setting `readOnlyEnabled` to `false` globally or per session keeps the old hide-and-reject behavior. The main agent is then told to ask you to enable **Enable the read-only parameter**, not to use `shared` or a fake write scope as a substitute. This declaration is only a plugin governance convention, not a physical read-only mount, file attribute or OS ACL. Violating writes can still happen and must be reported by the rules, guards and checks.

History inheritance sends completed turns to the subagent’s model provider and may increase input costs. An independent Agent Preset skips inheritance. If the host lacks `fork`, turn inheritance off and retry. This setting does not affect `send_message` or `orchestrate`.

## Models and scenarios

| Key | Default | Effect |
| --- | --- | --- |
| `workerProvider` | `""` | Legacy provider, migrated together with `workerModel`. |
| `workerModel` | `""` | Legacy model name. An existing DSH subagent default takes precedence on upgrade. |
| `workerReasoningEffort` | `""` | Blank uses the selected model’s default effort. |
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
| `superviseNotifyOnNoProgress` | `false` | Send a notice even without new activity. |
| `restoreTodoOnSupervision` | `true` | Restore the task list from a valid snapshot without adding to model history. |

The choice of minimal descriptions, tooltips or expanded help is a browser preference, not part of the session configuration.
