# 编排工具速查

[首页](../README.zh.md) · [English](tools.md) · [使用指南](guide.zh.md) · [配置参考](configuration.zh.md)

以下 4 个工具由插件提供给主代理。示例是工具参数，不是终端命令。日常使用时，直接向主代理描述任务即可。

| 要做的事 | 工具 | 何时返回 |
| --- | --- | --- |
| 交给一个子代理 | `delegate` | 启动后即返回，交付另行通知 |
| 对一批条目逐步处理 | `orchestrate` | 整批结束后返回 |
| 查状态、调整范围或退役 | `delegate_status` | 查询或变更后返回 |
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

- `cwd` 默认继承当前工作目录。`writeScope` 相对此目录填写；目录以 `/` 或 `/**` 结尾。跨工作区的路径需要明确授权。
- `isolation` 默认为 `auto`。`worktree` 要求独立 Git 工作树，无法创建时拒绝启动。`shared` 直接在共享目录工作。
- 写任务至少声明一条路径。共享写租约只协调声明范围，不扩大权限，也不能阻止其他进程写文件。
- 打开「启用只读参数」后，`readOnly: true` 可省略 `writeScope`，不能同时强制 `worktree`。关闭时，调研须使用 `shared`，声明范围并在提示中禁止写入。共享本身不等于只读。
- `provider` 与 `model` 成对指定，`reasoning_effort` 随模型提供。`agent_preset: "inherit"` 强制继承主代理预设。
- `team_task_id` 可引用已有的宿主任务，不能代替任务说明或写入范围。

## 批量编排

下面的 `orchestrate` 示例需要先开启「启用只读参数」。请把路径替换为项目中的实际页面。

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
- 模型优先级为阶段、批次、默认子代理。默认模型留空则跟随父模型。每层路由整体使用，不从下一层补思考强度。
- 隔离写入时，一个条目的所有阶段共用一棵树。共享写入时，整批共用一个写租约，需自行避免条目之间写入同一文件。批次不参加后台巡检。

## 查询与调整

先用 `delegate_status` 查询，例如 `{"action":"summary","limit":5}`。`limit` 只限制明细，不影响总数。省略 `action` 时使用 `query`。可用 `childId` 精确定位，`includeCompleted` 默认 `true`，`limit` 默认 20，范围 1–64。

修改必须指定 `action: "edit"` 和直属子代理的 `childId`。不要在查询中混入编辑字段。

| 状态 | 可执行的操作 |
| --- | --- |
| 正在写入 | 仅追加 `writeScope`。新旧范围取并集，先核对授权和租约冲突。 |
| 闲置且可复用 | 调整下一轮范围或只读状态，再用 `send_message` 唤醒。换模型仅限已绑定的备用路由。 |
| 不再需要复用 | 单独传 `retire: true`。退役不会自动合并或删除工作树。 |

运行中不能收窄范围、切换只读或换模型。投递结果不明时先核对状态，不要重复唤醒。交接后等待通知；连续查询同一份状态可能触发轮询保护，结束当前回合。

## 工作树管理

用 `worktree_manage` 的 `action` 选择操作。检查与合回通常按 `worktreeId` 或 `childId` 定位。

| 操作 | 用法 |
| --- | --- |
| `list` | 列出本会话的工作树。 |
| `inspect` | 查看提交、差异和未跟踪路径。合并冲突时保留现场。 |
| `merge` | `strategy` 为 `merge`、`squash` 或 `ff-only`。`autoStageDirty: true` 会暂存并提交未提交的改动，使用前先检查。 |
| `discard` | 丢弃工作树。`force: true` 可能丢失未提交或未合回的改动。 |
| `prune` | 清理孤立项。先显式传 `dryRun: true` 预览，默认并非预览。 |
| `recheckout` | 仅传 `childId`，为符合条件的驻留子代理另建工作树，不会自动唤醒。 |

非批次委派合回后默认保留 `synced` 工作树。原子代理仍可复用时直接用 `send_message`，不必先换树。唤醒前会检查未提交改动和未合回提交，确认安全后才同步最新主线。批次工作树合回后仍锁定。

最后一次合回可显式传 `deleteAfterMerge: true`。对已保留的 `synced` 工作树使用 `discard`。若合回成功但清理失败，先查现状，不要重复合并。
