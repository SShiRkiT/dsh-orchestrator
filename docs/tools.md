# Orchestration tools

[Home](../README.md) · [简体中文](tools.zh.md) · [Guide](guide.md) · [Configuration](configuration.md)

The plugin provides four tools to the main agent. The examples are tool arguments, not shell commands. In chat, just describe the work you want done.

| Goal | Tool | Returns |
| --- | --- | --- |
| Assign one task | `delegate` | On launch, with a later completion notice |
| Process a list in stages | `orchestrate` | When the whole batch settles |
| Check status, change scope or retire a subagent | `delegate_status` | After the query or change |
| Review, merge or clean up worktrees | `worktree_manage` | After the operation |

## Single delegation

For `delegate`, use `description` for a short title. Include the goal, boundaries, acceptance check and failure reporting instructions in `prompt`.

```json
{
  "description": "Fix mobile login layout",
  "prompt": "Change only the login styles. Check for form overflow at 360 px. If preview is unavailable, explain why. Leave validation alone.",
  "writeScope": ["src/login.css"],
  "isolation": "worktree"
}
```

If strict reuse returns `delegate-reuse-required`, check `details.candidates` first. If a separate delegation is necessary, explain why in a nonempty `allowNewReason`.

### Arguments shared by both dispatch tools

- `cwd` defaults to the current working directory. Give `writeScope` paths relative to it. End directory paths with `/` or `/**`. External paths require explicit authorization.
- `isolation` defaults to `auto`. `worktree` requires a separate Git checkout and fails if unavailable. `shared` uses the shared directory directly.
- Declare at least one path for writes. Shared write leases coordinate declared paths. They do not grant permissions or block other processes from writing.
- With the read-only option enabled, `readOnly: true` allows omitting `writeScope` and cannot be combined with forced `worktree` isolation. Otherwise, use `shared` for research, declare the scope and explicitly prohibit edits. Shared mode alone is not read-only.
- Specify `provider` and `model` together. Include `reasoning_effort` with the model pair. Use `agent_preset: "inherit"` to force the main agent’s preset.
- `team_task_id` can reference an existing DSH task. It does not replace the instructions or write scope.

## Batch pipelines

Enable the read-only option before trying this `orchestrate` example. Replace the paths with pages from your project.

```json
{
  "items": ["src/login.html", "src/signup.html"],
  "readOnly": true,
  "maxConcurrency": 2,
  "stages": [
    { "name": "Check", "prompt": "Check form labels and keyboard navigation. List issues and locations." },
    {
      "name": "Suggest",
      "prompt": "Suggest fixes for the previous findings without editing files.",
      "schema": {
        "type": "object",
        "properties": { "fixes": { "type": "array", "items": { "type": "string" } } },
        "required": ["fixes"]
      }
    }
  ]
}
```

- `items` accepts 1–64 JSON values. `stages` accepts 1–8 steps. `maxConcurrency` ranges from 1 to 16 and defaults to 3.
- Each stage receives the original item and the previous stage’s output. Optional `schema` takes an object-root JSON Schema. Items advance independently and results follow input order.
- A stage route overrides the batch route, which overrides the default subagent route. A blank default follows the parent model. Routes are selected as a unit, without borrowing effort from lower-priority routes.
- With isolation, each item keeps one worktree across stages. Shared writes use a single lease for the batch, so avoid overlapping writes between items. Batch tasks do not receive background checks.

## Status and edits

Try `delegate_status` with `{"action":"summary","limit":5}`. The limit affects detail rows only, not totals. The default action is `query`. Use `childId` for an exact match. `includeCompleted` defaults to `true`; `limit` defaults to 20 and accepts 1–64.

Changes require `action: "edit"` and a direct child’s `childId`. Leave edit fields out of queries.

| State | Available action |
| --- | --- |
| Running with write access | Extend `writeScope` only. The plugin checks authorization and lease conflicts before adding paths to the existing scope. |
| Idle and reusable | Adjust scope or read-only status for the next turn, then wake with `send_message`. Model changes are limited to bound fallback routes. |
| No longer needed | Send `retire: true` without other edits. Retirement does not merge or remove a worktree. |

While a task runs, you cannot narrow scope, toggle read-only mode or switch models. If delivery is uncertain, check status before sending another wake request. Wait for completion notices after handoff. Repeated polling with no new evidence can end the current turn.

## Worktree management

Choose an `action` for `worktree_manage`. Use `worktreeId` or `childId` to identify the target for inspection or merging.

| Action | Usage |
| --- | --- |
| `list` | List worktrees in the session. |
| `inspect` | Review commits, diffs and untracked paths. Merge conflicts leave the tree available for review. |
| `merge` | Choose `merge`, `squash` or `ff-only` as `strategy`. Inspect first: `autoStageDirty: true` stages and commits pending changes. |
| `discard` | Drop a worktree. `force: true` can destroy uncommitted or unmerged work. |
| `prune` | Clean up orphans. Pass `dryRun: true` explicitly to preview first. It is not the default. |
| `recheckout` | Supply only `childId` to create a fresh worktree for an eligible resident child without waking it. |

After a non-batch merge, the default is to keep a `synced` worktree. If the original subagent is eligible, use `send_message` directly. No new checkout is necessary. Before waking it, the plugin checks for uncommitted changes and unmerged commits and updates to the latest mainline commit only when safe. Merged batch worktrees stay locked.

For the last merge, pass `deleteAfterMerge: true`. Use `discard` for an already retained `synced` tree. If cleanup fails after a successful merge, inspect the state instead of merging again.
