# 编排工具速查

[首页](../README.zh.md) · [English](tools.md) · [使用指南](guide.zh.md) · [配置参考](configuration.zh.md)

以下 4 个工具由插件提供给主代理。示例是工具参数，不是终端命令。日常使用时，直接向主代理描述任务即可。

| 要做的事 | 工具 | 何时返回 |
| --- | --- | --- |
| 交给一个子代理 | `delegate` | 启动后即返回，交付另行通知 |
| 对一批条目逐步处理 | `orchestrate` | 默认立即回执官方后台 Job；显式前台或能力降级时整批结束后返回 |
| 查状态、调整范围/隔离/任务名、回收批次或子代理按轮成果，或取消 | `delegate_status` | 查询、变更或取消后返回；`result` 每次返回一页 |
| 检查、合回或清理工作树 | `worktree_manage` | 操作结束后返回 |

## 单项委派

`delegate` 的 `description` 是任务短标题。`prompt` 写清目标、边界、验收方法和失败时要报告什么。

```json
{
  "description": "修复登录页窄屏布局",
  "prompt": "只改登录页样式。在 360 px 宽度下检查表单是否溢出。无法预览时说明原因，不要修改校验逻辑。",
  "writeScope": ["src/login.css"],
  "isolation": "worktree"
}
```

若优先复用策略返回 `delegate-reuse-required`，先看 `details.candidates`。仍需独立委派时，用非空的 `allowNewReason` 解释原因。

### 两种派发工具共用的参数

- `cwd` 默认继承当前目录。`writeScope` 相对此目录填写，目录以 `/` 或 `/**` 结尾。
- `isolation` 默认为 `auto`。`worktree` 要求独立 Git 工作树，无法创建时拒绝启动。`shared` 直接在共享目录工作。
- 写任务至少声明一条路径。共享写租约只协调声明范围，不扩大权限，也不能阻止其他进程写文件。`writeScope` 与租约是插件声明和协调，不是 OS ACL。
- 自 v2.1.0 起 `readOnly` 参数常驻开放（旧持久化配置中的退役键 `readOnlyEnabled` 读取时静默忽略）。只读任务显式传 `readOnly: true` 并省略或传空 `writeScope`，不占写租约、不建工作树；它属于插件治理层声明，而非物理只读挂载、文件属性或 OS ACL。
- `provider` 与 `model` 成对指定，`reasoning_effort` 随模型提供。`agent_preset: "inherit"` 强制继承主代理预设。
- `team_task_id` 可引用已有的宿主任务，不能代替任务说明或写入范围。

### 文件访问与用户指令

主代理根据用户指令确认范围。`delegate_status({action: "source"})` 返回最近一条真实用户原文。传 `seq` 可反复核对指定事件。历史缺失时返回提示。

`cwd` 用于定位，`writeScope` 用于协调写租约。实际访问和跨工作区审批由 DSH 管理。

## 批量编排

下面的 `orchestrate` 只读示例默认可用，不需要先开启开关。请把路径替换为项目中的实际页面。

```json
{
  "items": ["src/login.html", "src/signup.html"],
  "readOnly": true,
  "maxConcurrency": 2,
  "stages": [
    { "name": "检查", "prompt": "检查表单标签和键盘导航，列出问题及位置。" },
    {
      "name": "建议",
      "prompt": "根据上一步的结果逐项给出修复建议，不修改文件。",
      "schema": {
        "type": "object",
        "properties": { "fixes": { "type": "array", "items": { "type": "string" } } },
        "required": ["fixes"]
      }
    }
  ]
}
```

- `items` 接受 1–64 个 JSON 条目。`stages` 接受 1–8 个阶段。`maxConcurrency` 为 1–16，默认 3。
- 每个阶段收到原始条目和上一步的输出。可选 `schema` 使用以对象为根的 JSON Schema。各条目独立推进，按输入顺序返回。
- 主代理按情形表为 `delegate`、`orchestrate` 和各阶段选模。用户本次指定优先。新代理依次采用阶段路由、批次路由和默认配置。
- 后续阶段默认沿用当前代理和模型。成对传 `provider` 与 `model` 可换模，单传 `reasoning_effort` 可调整强度。切换启动预设或需要独立身份时设 `reuse: false`。`agentsStarted` 统计新建身份数。
- 声明了 `schema` 的阶段改为校验纯文本严格 JSON（移除已废弃的 `outputSchema`/`structured_output`/`result.structured`），仅放行 `stopReason === 'completed'` 的运行输出并逐阶段保存。
- 隔离写入时，一个条目的所有阶段共用一棵树。共享写入时，整批共用一个写租约，需自行避免条目之间写入同一文件。官方后台 Job 中仍在执行的阶段会登记到既有巡检；显式前台运行或降级到前台的阶段不参加巡检。
- `background` 默认 `true`。宿主提供官方 Job 服务时，立即返回紧凑回执（`compact: true`、`background: true`、`status: "running"`、`jobId`、`batchId`、`storage`、`persistent`、`domainName`、`hint`），不等待 worker。只有显式传 `background: false` 才强制前台等待整批并返回结果：结果序列化不超过 50,000 字符时返回 `{ kind, agentsStarted, results, errors }`（可带 `details`）；超过时改为返回带 `batchId` 的紧凑回执（`compact: true`、`background: false`、`status: "completed"` 等），不再因整包超限丢弃成果或回执。
- 宿主缺少官方 Job 服务，或启动前返回 `JOB_CONTROLLER_UNAVAILABLE` 时，插件在 `details.backgroundDegraded` 如实标明 `{ code, fallback: "foreground", message }`，并且只在当前调用中前台执行一次。其他启动失败直接报错，不自动重试，也不改为前台重跑；同一根会话的同一在途批次不会重复启动 Job。

### 回收与取消批次

批次以创建它的根会话为所有者。只有同一根会话能读取成果或取消其活动 Job；其他根即使持有 `batchId` 也读不到（`BATCH_NOT_FOUND`），取消只会得到 `not-found`。在重派或尝试复用前，先按 `batchId` 回收已保存成果。

- **分页读取。** `{"action":"result","batchId":"…"}` 每次返回一页原始 JSON 片段。`batchId` 必填；可选 `itemIndex`、`stageIndex`（均从 0 开始）、`offset`（从 0 开始的 UTF-16 码元偏移，默认 0）、`pageSize`（16–16000，默认 12000；同时受原始文本和 JSON 转义后长度约束，不保证填满）。只传 `batchId` 读取最终结果 `final`；只传 `itemIndex` 读取最终结果中的该项 `final-item`；只传 `stageIndex` 读取该阶段已保存条目 `stage`；两者同传读取该阶段单项 `stage-item`。最终视图要求批次已结束；运行中或中断时读取最终视图报 `RESULT_NOT_AVAILABLE`，但可按 `stageIndex` 读取已落盘的阶段成果，中断批次不会自动复跑。
- **按真实游标续读。** 回执 `details` 含 `text`（本页原始 JSON 片段）、`view`、`meta`、`offset`、`limit`、`totalChars`、`nextOffset`、`complete`、`storage`（`persistent` 或 `memory`）、`persistent`、`domainName`。把上一页的 `details.nextOffset` 原样作为下一页 `offset`，直到 `nextOffset: null` 才算读完；不要按 `offset + pageSize` 自行推算，也不要假定每页填满。拼接各页 `text` 后再 `JSON.parse` 即得完整视图，分页不会拆开代理对或转义序列。`STORAGE_FAILURE` 等错误保留原始错误码，不会静默降级成内存结果。
- **取消。** `{"action":"cancel","batchId":"…"}` 可带可选非空 `reason`，只取消当前根会话中该 `batchId` 的活动官方 Job。`outcome: "requested"` 表示已向该 Job 请求取消；`not-found` 表示当前根没有该活动 Job（可能已结束、已取消或不属于当前根），不会请求宿主终止其他任务。取消不删除已保存的阶段成果，之后仍可分页读取。批次 `result` 接受 `batchId`、`itemIndex`、`stageIndex`、`offset`、`pageSize`（或用 `childId` 与可选 `turn` 走下方按轮冷读兜底）；`cancel` 只接受 `batchId`、`reason`。
- **容量与持久模式。** 每个阶段条目和最终结果都会先等待写入成果存储，再回报完成；保存失败会明确报错，不假装已保存或已完成。宿主 `storageDomain` 可用时写入插件私有持久域 `dsh_orchestrator_batch_results`（逐条记录布局），打开失败明确报错而不降级为内存；未提供时使用内存模式，服务重启后不保留。已结束或中断的批次默认保留 7 天；成果域最多保留 128 个批次元数据（含过期墓碑），超出时先清理最旧墓碑，没有墓碑可清则报 `LIMIT_EXCEEDED`，不会静默驱逐存活批次。单个阶段条目或最终结果的序列化上限为 1,000,000 字符，单批全部阶段与最终结果合计上限为 8,000,000 字符，单条存储记录上限为 16,384 字符；超限明确拒绝，不截断、不丢已有数据。到期后的读取报 `BATCH_EXPIRED`，载荷已回收。

## 查询与调整

先用 `delegate_status` 查询，例如 `{"action":"summary","limit":5}`。`limit` 只限制明细，不影响总数。省略 `action` 时使用 `query`。可用 `childId` 精确定位，`includeCompleted` 默认 `true`，`limit` 默认 20，范围 1–64。

修改必须指定 `action: "edit"` 和直属子代理的 `childId`。不要在查询中混入编辑字段。

| 状态 | 可执行的操作 |
| --- | --- |
| 正在写入 | 追加 `writeScope`，租约冲突检查通过后取并集。 |
| 闲置且可复用 | 编辑下一轮 `writeScope`、`readOnly`、`isolation`（`auto`、`worktree`、`shared`）、`description`、模型或推理强度，再用 `send_message` 唤醒。 |
| 不再需要复用 | 单独传 `retire: true`。退役不会自动合并或删除工作树。 |

切换 `isolation` 解耦了 `worktree` 单树历史绑定，支持 `lastWorktreeId` 复用、冷/热续跑切换工作目录并跨 `cwd` 重算 `writeScope`。更新 `description` 会同步刷新插件侧状态表、时间线、巡检与重试标签（原生 `list_agents` 受宿主只追加目录约束不变）。任务运行中需待闲置后再收窄范围、切换只读、切换隔离或换模型。

### 按轮冷读兜底

DSH 原生 closing message 仍为常规交付通道。若怀疑流式尾声被打断导致吞报告或截断，可调用 `delegate_status({"action":"result","childId":"…","turn":2})`（省略 `turn` 查看轮次目录）。该能力零新增存储冷读各轮输出，识别 `omitClosingText`（`send_message` 配对补齐）与尾声打断，并配合 `subagent/end` 有界缓存兜底。

## 工作树管理

用 `worktree_manage` 的 `action` 选择操作。检查与合回通常按 `worktreeId` 或 `childId` 定位。

| 操作 | 用法 |
| --- | --- |
| `list` | 列出本会话的工作树。 |
| `inspect` | 查看提交、差异和未跟踪路径。合并冲突时保留现场。 |
| `merge` | `strategy` 为 `merge`、`squash` 或 `ff-only`。`autoStageDirty: true` 会暂存并提交未提交的改动，使用前先检查。 |
| `discard` | 丢弃工作树。`force: true` 可能丢失未提交或未合回的改动。 |
| `prune` | 清理孤立项。先显式传 `dryRun: true` 预览，默认并非预览。 |

非批次委派合回后默认保留 `synced` 工作树。原子代理仍可复用时直接用 `send_message`，不必先换树。唤醒前会检查未提交改动和未合回提交，确认安全后才同步最新主线。批次工作树合回后仍锁定，不能直接续跑。

**批后续跑。** 租约释放后，当前代理按普通委派编辑和续跑，失败阶段也可由原代理返工。重启后仅当前绑定能继续使用该工作树。历史成果可按批次、条目和阶段回看。

最后一次合回可显式传 `deleteAfterMerge: true`。对已保留的 `synced` 工作树使用 `discard`。若合回成功但清理失败，先查现状，不要重复合并。
