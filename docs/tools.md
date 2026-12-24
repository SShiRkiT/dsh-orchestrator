# Orchestration tools

[Home](../README.md) · [简体中文](tools.zh.md) · [Guide](guide.md) · [Configuration](configuration.md)

The plugin provides four tools to the main agent. The examples are tool arguments, not shell commands. In chat, just describe the work you want done.

| Goal | Tool | Returns |
| --- | --- | --- |
| Assign one task | `delegate` | On launch, with a later completion notice |
| Process a list in stages | `orchestrate` | Immediately with an official background Job receipt by default; when the whole batch settles only in explicit foreground mode or after capability fallback |
| Check status, adjust scope/isolation/title, retrieve batch or child turn results, or cancel | `delegate_status` | After the query, change or cancel request; `result` returns one page per call |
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

- `cwd` defaults to the current directory. Use paths relative to it in `writeScope`. End directory paths with `/` or `/**`.
- `isolation` defaults to `auto`. `worktree` requires a separate Git checkout and fails if unavailable. `shared` uses the shared directory directly.
- Declare at least one path for writes. Shared write leases coordinate declared paths. They do not grant permissions or block other processes from writing. `writeScope` and leases are plugin declarations and coordination, not an OS ACL.
- `readOnly` is always available in v2.1.0 (the retired `readOnlyEnabled` key in legacy configs is silently ignored). Pass `readOnly: true` explicitly with an omitted or empty `writeScope`; it takes no write lease and creates no worktree. It is a plugin-governance read-only declaration rather than a physical read-only mount, file attribute or OS ACL.
- Specify `provider` and `model` together. Include `reasoning_effort` with the model pair. Use `agent_preset: "inherit"` to force the main agent’s preset.
- `team_task_id` can reference an existing DSH task. It does not replace the instructions or write scope.

### File access and user instructions

The main agent checks scope against the user’s instructions. Use `delegate_status({action: "source"})` to review the latest direct user message. Supply `seq` to review a specific event again. Missing history is reported as such.

`cwd` locates the work. `writeScope` coordinates write leases. DSH controls actual access, including cross-workspace approval.

## Batch pipelines

This read-only `orchestrate` example works by default; no setting needs to be enabled first. Replace the paths with pages from your project.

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
- The main agent selects routes from the scenario table for `delegate`, `orchestrate` and individual stages. Explicit user choices take precedence. New agents use the stage, batch or default route, in that order.
- Later stages reuse the current agent and model. Set `provider` and `model` to switch, or set only `reasoning_effort` to adjust effort. Use `reuse: false` for a fresh agent or a different startup preset. `agentsStarted` counts new identities.
- Schema stages validate strict plain-text JSON output (replacing deprecated `outputSchema`/`structured_output`/`result.structured`), accepting only runs with `stopReason === 'completed'`, and store each stage separately.
- With isolation, each item keeps one worktree across stages. Shared writes use a single lease for the batch, so avoid overlapping writes between items. Still-running stages in an official background Job are registered with the existing checks; explicit foreground runs or stages degraded to foreground are not checked.
- `background` defaults to `true`. When the host provides the official Job service, the call returns immediately with a compact receipt (`compact: true`, `background: true`, `status: "running"`, `jobId`, `batchId`, `storage`, `persistent`, `domainName`, `hint`) without waiting for workers. Only explicit `background: false` forces the foreground wait for the whole batch and returns its result: when the serialized result is within 50,000 characters it returns `{ kind, agentsStarted, results, errors }` (possibly with `details`); above that it returns a compact receipt carrying `batchId` (`compact: true`, `background: false`, `status: "completed"` and so on) instead of discarding results or receipts because the whole payload is too large.
- When the host lacks the official Job service or returns `JOB_CONTROLLER_UNAVAILABLE` before starting, the plugin reports it honestly in `details.backgroundDegraded` as `{ code, fallback: "foreground", message }` and runs in the foreground exactly once for this call. Other start failures are thrown directly, with no automatic retry and no rerun in the foreground. The same in-flight batch for the same root session is never started as a second Job.

### Retrieve and cancel a batch

A batch belongs to the root session that created it. Only that same root can read its results or cancel its active Job; another root gets `BATCH_NOT_FOUND` even with the `batchId`, and cancellation only returns `not-found`. Retrieve saved results by `batchId` before dispatching again or attempting reuse.

- **Paged reading.** `{"action":"result","batchId":"…"}` returns one page of raw JSON text per call. `batchId` is required; optional fields are `itemIndex` and `stageIndex` (both from 0), `offset` (UTF-16 code-unit offset from 0, default 0) and `pageSize` (16–16000, default 12000; bounded by both raw and JSON-escaped length, and not guaranteed to fill). With only `batchId` it reads the final result `final`; with only `itemIndex`, that item in the final result `final-item`; with only `stageIndex`, all saved entries for that stage `stage`; with both, that single stage item `stage-item`. The final view requires a finished batch. While running or interrupted, reading the final view returns `RESULT_NOT_AVAILABLE`, but saved stage results can still be read by `stageIndex`; an interrupted batch never reruns automatically.
- **Follow the real cursor.** The `details` receipt includes `text` (this page’s raw JSON fragment), `view`, `meta`, `offset`, `limit`, `totalChars`, `nextOffset`, `complete`, `storage` (`persistent` or `memory`), `persistent` and `domainName`. Pass the previous page’s `details.nextOffset` unchanged as the next `offset` until `nextOffset: null`; do not compute `offset + pageSize` yourself or assume a page is full. Concatenate `text` from each page, then `JSON.parse` for the complete view. Pages never split a surrogate pair or escape sequence. Errors such as `STORAGE_FAILURE` keep their original error code and never silently downgrade to an in-memory result.
- **Cancellation.** `{"action":"cancel","batchId":"…"}` accepts an optional nonempty `reason` and cancels only the active official Job for that `batchId` in the current root session. `outcome: "requested"` means cancellation was requested for that Job; `not-found` means this root has no active Job for it (it may have finished, been cancelled already or belong to another root), and the host is not asked to stop another task. Cancellation does not delete saved stage results, which remain readable in pages. Batch `result` accepts `batchId`, `itemIndex`, `stageIndex`, `offset`, `pageSize` (or `childId` with optional `turn` for the cold-read fallback below); `cancel` accepts only `batchId`, `reason`.
- **Capacity and persistence modes.** Every stage entry and the final result are written to the results store before completion is reported; a save failure is reported explicitly and never passed off as saved or completed. When host `storageDomain` is available, results go to the plugin-private persistent domain `dsh_orchestrator_batch_results` (per-record layout); a failed open is an explicit error and never downgrades to memory. Without that service results use memory mode and are lost when the service restarts. Finished or interrupted batches are retained for 7 days by default. The results domain holds at most 128 batch metadata records including expired tombstones; when over capacity it first removes the oldest tombstones, and if none are removable it returns `LIMIT_EXCEEDED` rather than silently evicting live batches. The serialized limit is 1,000,000 characters for one stage entry or final result, 8,000,000 characters for all stage entries plus the final result in one batch, and 16,384 characters per stored record. Exceeding a limit is an explicit refusal that neither truncates nor discards existing data. Reading an expired batch returns `BATCH_EXPIRED`; its payload has been reclaimed.

## Status and edits

Try `delegate_status` with `{"action":"summary","limit":5}`. The limit affects detail rows only, not totals. The default action is `query`. Use `childId` for an exact match. `includeCompleted` defaults to `true`; `limit` defaults to 20 and accepts 1–64.

Changes require `action: "edit"` and a direct child’s `childId`. Leave edit fields out of queries.

| State | Available action |
| --- | --- |
| Running with write access | Append paths to `writeScope` after checking for lease conflicts. |
| Idle and reusable | Edit `writeScope`, `readOnly`, `isolation` (`auto`, `worktree`, `shared`), `description`, model pair or reasoning effort. Wake with `send_message`. |
| No longer needed | Send `retire: true` without other edits. Retirement does not merge or remove a worktree. |

Switching `isolation` decouples single-tree history binding, supports `lastWorktreeId` reuse and cold/hot `cwd` switching, and recomputes `writeScope` across `cwd`. Updating `description` refreshes plugin status tables, timelines, patrol notices and retry labels (native `list_agents` stays append-only per host). While a task runs, scope narrowing, read-only toggles, isolation switches and model changes wait until idle.

### Cold-read fallback by child turn

DSH’s native closing message remains the primary delivery channel. When a closing reply appears swallowed or truncated after a tail interruption, call `delegate_status({"action":"result","childId":"…","turn":2})` (omit `turn` to inspect the turn directory). This cold-reads turn logs with zero extra storage, detects `omitClosingText` (`send_message` pairing) and tail interruptions, and pairs with the bounded `subagent/end` cache.

## Worktree management

Choose an `action` for `worktree_manage`. Use `worktreeId` or `childId` to identify the target for inspection or merging.

| Action | Usage |
| --- | --- |
| `list` | List worktrees in the session. |
| `inspect` | Review commits, diffs and untracked paths. Merge conflicts leave the tree available for review. |
| `merge` | Choose `merge`, `squash` or `ff-only` as `strategy`. Inspect first: `autoStageDirty: true` stages and commits pending changes. |
| `discard` | Drop a worktree. `force: true` can destroy uncommitted or unmerged work. |
| `prune` | Clean up orphans. Pass `dryRun: true` explicitly to preview first. It is not the default. |

After a non-batch merge, the default is to keep a `synced` worktree. If the original subagent is eligible, use `send_message` directly. No new checkout is necessary. Before waking it, the plugin checks for uncommitted changes and unmerged commits and updates to the latest mainline commit only when safe. Merged batch worktrees stay locked and cannot be resumed directly.

**After a batch.** Once leases are released, use normal edit and `send_message` operations for the current agent, including after a failed stage. Only the current binding can resume a worktree after restart. Historical stage results remain available by batch, item and stage.

For the last merge, pass `deleteAfterMerge: true`. Use `discard` for an already retained `synced` tree. If cleanup fails after a successful merge, inspect the state instead of merging again.
