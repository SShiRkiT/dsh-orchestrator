# 调度配置参考

[首页](../README.zh.md) · [English](configuration.md) · [使用指南](guide.zh.md) · [工具参数](tools.zh.md)

以下是插件的全局配置键。调度面板中的「仅当前会话」会覆盖本会话的面板设置，不会修改全局默认。主代理模型仍在 DSH 中选择。

## 主代理工具

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 启用调度。关闭后恢复常规工具，不能新建委派和编排。 |
| `allowedTools` | 未设置 | 指定数组会替换默认白名单，`[]` 表示清空。 |
| `mainAgentCollaborationEnabled` | `false` | 允许主代理在权限范围内参与执行，可能增加调用和写入冲突。 |
| `allowAgentTeam` | `true` | 允许使用已注册的任务板工具。关闭优先于白名单，不切换宿主团队模式。 |

默认白名单包括以下 10 项，另按 `allowAgentTeam` 补入已注册的 `team_task_*` 任务板工具。

| 用途 | 工具 |
| --- | --- |
| 派发与验收 | `delegate`、`orchestrate`、`delegate_status`、`worktree_manage` |
| 工作树切换 | `enter_worktree`、`exit_worktree` |
| 沟通与规划 | `send_message`、`interrupt_agent`、`todo_write`、`ask_user_question` |

主代理的工具列表在下次模型请求时更新，调用时会重新检查权限。默认不放行 `wait_agent`。协同关闭时，成功交接的回执会提示主代理等待通知，不强制结束回合，也不能保证模型始终遵循提示。

## 子代理和目录

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `childReusePolicy` | `adaptive` | 按需复用，也可选 `strict` 或 `independent`。 |
| `childIdleTimeoutMinutes` | `5` | 闲置归档时限，0–525600 分钟。`0` 不再自动归档。 |
| `worktreeIsolationEnabled` | `true` | 自动模式下，Git 写任务使用独立工作树。 |
| `deleteWorktreeAfterMerge` | `false` | 合回时默认保留目录和分支。单次 `deleteAfterMerge` 优先。 |
| `readOnlyEnabled` | `true` | 默认在派发工具中提供 `readOnly` 参数；设为 `false`（全局或会话）时隐藏并拒绝该参数。只提供插件治理声明，不提供物理只读或 OS ACL。 |
| `delegateInheritContextEnabled` | `false` | 新建委派时复制主会话已结束的轮次。 |
| `peerReadOnlyConsultEnabled` | `false` | 同父子代理可共享已读文件的位置索引并互相咨询。 |

`strict` 优先复用模型、预设和执行环境兼容的闲置子代理。`independent` 禁止手工唤醒已结束的委派，但允许向运行中的任务补充消息。更改策略或延长时限不会恢复已归档的子代理。

只读参数默认开启：`readOnly: true` 必须显式传入，可省略 `writeScope` 或传空数组，不占写租约、不建工作树，但不能与非空 `writeScope` 或强制 `worktree` 同用。显式把全局或会话的 `readOnlyEnabled` 设为 `false` 会保留隐藏和拒绝行为，主代理会被提示开启「启用只读参数」，而不是用 `shared` 或虚假写域冒充只读。该声明只是插件治理层约定，不是物理只读挂载、文件属性或 OS ACL；仍可能发生违规写入，须依靠规则、守卫与巡检如实报告。

开启历史继承后，已结束的轮次会发送给子代理使用的模型服务商，可能增加输入费用。独立 Agent Preset 不继承历史。若宿主不支持 `fork`，可关闭继承后再试。此项不影响 `send_message` 或 `orchestrate`。

## 模型与情形

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `workerProvider` | `""` | 旧版默认模型的服务商，与 `workerModel` 成对迁移。 |
| `workerModel` | `""` | 旧版模型名。升级时优先采用 DSH 的默认子代理模型。 |
| `workerReasoningEffort` | `""` | 留空使用所选模型的默认思考强度。 |
| `workerAgentPreset` | `""` | 留空继承主代理的 Agent Preset。 |
| `scenarioRoutingEntries` | `[]` | 最多 64 条情形路由，逐条启用。 |
| `scenarioRoutingEnabled` | `false` | 兼容旧记录的汇总值，面板保存时按启用条目更新。 |

每条情形需要 `scenario`、`provider` 和 `model`。`scenarioLabel` 仅供显示。还可设置 `enabled`、`reasoningEffort`、`agentPreset` 和 `fallbackRoutes`。情形预设留空沿用默认子代理预设，`__inherit__` 强制继承主代理预设。

## 异常恢复

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `autoRetryEnabled` | `true` | 对宿主未能恢复的流中断、超时等异常使用原模型重试。 |
| `autoRetryMaxAttempts` | `2` | 面板可选 1–3 次。配置值 `0` 停止插件层重试。 |
| `workerFallbackEnabled` | `false` | 启用故障恢复备用列表。主代理按情形表主动选模与该开关独立。 |
| `workerFallbackMode` | `manual` | `manual` 由主代理选择；`auto` 在符合条件的异常回合结束后切换。 |
| `workerFallbackRoutes` | `[]` | 按优先级排列备用模型，每项含 `provider`、`model` 和可选 `reasoningEffort`。 |

情形省略 `fallbackRoutes` 时使用默认列表，`[]` 表示不回退，非空列表完全替代默认列表。临时指定且未绑定情形的模型没有备用列表。重试不保证更换服务商账号。

## 后台巡检

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `superviseEnabled` | `true` | 启用委派巡检。 |
| `superviseIntervalSeconds` | `600` | 间隔 10–86400 秒。 |
| `superviseMaxNoticesPerChild` | `3` | 每个子代理最多通知 0–20 次，有限模式下 `0` 表示关闭。 |
| `superviseUnlimited` | `false` | 忽略次数上限，直到任务结束；无进展时也通知。 |
| `superviseNotifyOnNoProgress` | `false` | 没有新活动时也通知。 |
| `restoreTodoOnSupervision` | `true` | 有有效快照时恢复任务列表，不向模型历史追加内容。 |

「详细说明展示」可选「极简」「气泡」或「展开」。这是浏览器本地偏好，不属于会话配置。
