# 安装与版本兼容

[首页](../README.zh.md) · [English](compatibility.md) · [使用指南](guide.zh.md) · [版本记录](https://github.com/SShiRkiT/dsh-orchestrator/releases)

## 选择插件版本

已发布的插件 v2.0.3 面向 DSH Desktop 和 Web GUI，界面随宿主切换中英文。插件适配的宿主范围为 `>=0.3.0-rc.1 <0.4.0-0`，要求 Node.js 22 或更高版本。宿主的运行要求可能更高，请同时查看 [DSH 说明](https://github.com/deepseek-ai/deepseek-harness)。

| 插件版本 | DSH 版本范围 |
| --- | --- |
| v2.0.0 至 v2.0.3 | `>=0.3.0-rc.1 <0.4.0-0` |
| v1.2.1 至 v1.2.3 | `>=0.2.2-rc.2 <0.2.3-0`、从 `0.2.3-alpha.1` 开始的 `0.2.3-alpha.*`、`>=0.3.0-0 <0.4.0-0` |
| v1.1.5 至 v1.2.0 | `>=0.2.2-rc.2 <0.2.3-0`、从 `0.2.3-alpha.1` 开始的 `0.2.3-alpha.*`、`0.3.0-alpha.1` |
| v1.0.0 至 v1.1.4 | `>=0.2.2-rc.2 <0.2.3-0` |
| v0.8.0 至 v0.8.2 | `<=0.2.2-rc.1`，旧包名 `dsh-orchestrator` |

表中列出适配范围，不代表每一版桌面客户端都经过实测。使用 DSH `0.2.2-rc.5` 且暂时不升级时，可保留插件 v1.2.3。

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

## 从 v1.x 升级

1. 先确认 DSH 版本。v2.0.0 不再使用旧版工具注册接口。
2. 检查「默认子代理」。已设置的 DSH 默认模型优先；未设置时，插件尝试将旧版完整的服务商和模型组合迁移一次。宿主设置不可写或迁移失败时，保留旧配置作为后备。
3. 若想始终沿用父模型，在面板中明确选择「跟随父模型（默认）」。只填写服务商或模型名会导致派发失败。
4. 查看「更多 → 合回后删除工作树」。默认保留单项委派的工作树供下一轮使用。希望每次合回后清理时再打开此项。

## 常见问题

**看不到调度按钮？** 确认插件安装在当前配置中，完全退出并重启客户端。插件需要后端服务和 Web 客户端扩展同时加载。

**重启后任务会自动继续吗？** 不会。宿主存储可用时，插件核对委派记录、工作树和写租约。确认任务已停止才释放对应租约，状态不明时保留保护。中断的批次不会自动复跑未完成阶段，但已保存的阶段成果仍可按 `batchId` 分页读取。存储不可用时只能使用内存记录，重启后不保留批次成果。

**只读参数还需要手动开启吗？** 不需要。自 v2.0.2 起 `readOnlyEnabled` 默认开启，主代理须显式传 `readOnly: true`；如果之前显式设为 `false`（包括会话设置），参数仍会隐藏并拒绝传入。它只是插件的只读声明，不是物理防写或 OS ACL，不能保证文件绝对未被写入。

**为什么某个会话的设置没有更新？** 检查「仅当前会话」。独立快照不会自动同步后续全局修改。关闭并确认会删除快照，请先记下要保留的设置。
