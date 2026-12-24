# 安装与版本兼容

[首页](../README.zh.md) · [English](compatibility.md) · [使用指南](guide.zh.md) · [版本记录](https://github.com/SShiRkiT/dsh-orchestrator/releases)

## 选择插件版本

插件 v2.1.0 面向 DSH Desktop 和 Web GUI，界面随宿主切换中英文。插件适配的宿主范围为 `>=0.4.0-alpha.1 <0.5.0-0`（`schemastery >=3.20.2-alpha.3 <4.0.0`），要求 Node.js 22 或更高版本。宿主的运行要求可能更高，请同时查看 [DSH 说明](https://github.com/deepseek-ai/deepseek-harness)。

| 插件版本 | DSH 版本范围 |
| --- | --- |
| v2.1.0 | `>=0.4.0-alpha.1 <0.5.0-0` |
| v2.0.0 至 v2.0.4 | `>=0.3.0-rc.1 <0.4.0-0` |
| v1.2.1 至 v1.2.3 | `>=0.2.2-rc.2 <0.2.3-0`、从 `0.2.3-alpha.1` 开始的 `0.2.3-alpha.*`、`>=0.3.0-0 <0.4.0-0` |
| v1.1.5 至 v1.2.0 | `>=0.2.2-rc.2 <0.2.3-0`、从 `0.2.3-alpha.1` 开始的 `0.2.3-alpha.*`、`0.3.0-alpha.1` |
| v1.0.0 至 v1.1.4 | `>=0.2.2-rc.2 <0.2.3-0` |
| v0.8.0 至 v0.8.2 | `<=0.2.2-rc.1`，旧包名 `dsh-orchestrator` |

表中列出适配范围，不代表每一版桌面客户端都经过实测。仍使用 DSH 0.3.x 时请保留插件 v2.0.4；仍使用 DSH `0.2.2-rc.5` 时请保留插件 v1.2.3。

## 从 npm 或 GitHub 安装

以下公开安装方式获取已发布版本，具体可用版本以[版本记录](https://github.com/SShiRkiT/dsh-orchestrator/releases)和 npm 为准。

在「添加插件 → 安装第三方插件」中填入以下任意一项：

```text
@sshirkit/dsh-orchestrator
https://github.com/SShiRkiT/dsh-orchestrator
github:SShiRkiT/dsh-orchestrator#main
```

命令行安装时二选一。以下使用 `desktop` 配置，其他环境请替换为实际使用的配置名。

```bash
dsh plugin --profile desktop add @sshirkit/dsh-orchestrator
```

```bash
dsh plugin --profile desktop add https://github.com/SShiRkiT/dsh-orchestrator
```

## 从 v2.0.x 或 v1.x 升级

1. 先确认 DSH 版本。v2.1.0 面向 DSH `>=0.4.0-alpha.1 <0.5.0-0`，并将重试钩子、结构化阶段校验与 `remote:` 服务键迁至 DSH 0.4.0。
2. v2.1.0 移除 `readOnlyEnabled` 开关：`readOnly` 参数常驻开放，旧持久化配置中的 `readOnlyEnabled` 读取时静默忽略。
3. 新增独立右侧栏组件「调度原话与交付」（`orchestrator-digest`），默认开启，可在 DSH 插件页独立停用或启用。
4. 从 v1.x 升级时先检查「默认子代理」：已设置的 DSH 默认模型优先，未设置时尝试将旧版完整的服务商和模型组合迁移一次。选择「跟随父模型（默认）」可沿用主代理模型。

## 常见问题

**看不到调度按钮或「调度原话与交付」标签？** 确认插件安装在当前配置中，完全退出并重启客户端，确保两个后端组件与 Web 客户端扩展同时加载。

**重启后任务会自动继续吗？** 宿主存储可用时，插件核对委派记录、工作树和写租约，确认任务已停止才释放对应租约，状态不明时保留保护。已保存的阶段成果仍可按 `batchId` 分页读取。存储不可用时只能使用内存记录。

**只读参数还需要手动开启吗？** v2.1.0 起 `readOnly` 常驻开放，旧配置或会话快照中的 `readOnlyEnabled` 键读取时静默忽略。它仍是插件治理层的声明，而非物理只读挂载或 OS ACL。

**为什么某个会话的设置没有更新？** 检查「仅当前会话」。独立快照不会自动同步后续全局修改。关闭并确认会删除快照，请先记下要保留的设置。
