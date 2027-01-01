<div align="center">

*Start from 28th October*

# DSH-Orchestrator

###### 支持语言：

## 简体中文 | [English](README.md)

#### 主代理模型规划，子代理模型隔离执行 —— DeepSeek Harness 的「调度 · 监管 · 协调 · 汇总」主从编排插件

![DSH-Orchestrator 像素风封面](docs/images/hero-banner.png)

[![version](https://img.shields.io/github/v/release/SShiRkiT/dsh-orchestrator?label=version&color=4176E6&style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator/releases/latest)
[![dsh-plugin](https://img.shields.io/badge/DeepSeek%20Harness-dsh--plugin-4176E6?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![platform](https://img.shields.io/badge/platform-Web%20GUI%20%7C%20Desktop-5c6bc0?style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator)
[![node](https://img.shields.io/badge/node-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![module](https://img.shields.io/badge/module-ESM-F7DF1E?style=flat-square&logo=javascript&logoColor=black)](package.json)
[![license](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/SShiRkiT/dsh-orchestrator?style=flat-square&logo=github)](https://github.com/SShiRkiT/dsh-orchestrator/stargazers)
[![npm](https://img.shields.io/npm/v/@sshirkit/dsh-orchestrator?color=cb3837&style=flat-square)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)
[![npm 下载量](https://img.shields.io/npm/d18m/@sshirkit/dsh-orchestrator?style=flat-square&label=downloads)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)

[特性总览](#特性总览) · [特性详解](#特性详解) · [安装方式与注意事项](#安装方式) · [插件配置项](#插件配置项)

</div>

**dsh-orchestrator** 是 DeepSeek Harness（DSH）的多模型编排插件。**主代理**负责理解需求、拆分任务和验收，**子代理**可以用不同的模型，在各自的工作目录里并行开发。哪份改动可以合回，哪份还要返工，主代理可以逐份决定。

---

https://github.com/user-attachments/assets/f540b545-c697-4bbc-abb2-d55f74041172

> [▶ 在 B 站观看演示（喜欢的话帮忙点个赞，谢谢啦 ヽ(・∀・)）](https://www.bilibili.com/video/BV1b7yBznEM9/)

---

<div align="center">

## 特性总览

</div>

| 特性 | 能做什么 |
| --- | --- |
| [主代理工具白名单](#主代理工具白名单) | 让主模型专心规划和验收，也可以只放行源码阅读和检索。 |
| [按任务分配模型](#按任务分配模型) | 设计、开发和审查可以分别使用不同的模型与预设。 |
| [后台巡检与纠偏](#后台巡检与纠偏) | 主代理能在任务结束前发现进度异常，直接通知正在工作的子代理。 |
| 「调度原话与交付」侧栏 | 在独立右侧栏集中查看真人原话、已完成 `delegate` 交付与已完成 `orchestrate` 批次交付。 |
| [写入范围协调](#写入范围协调) | 共用目录时，开工前就能发现两个任务打算改同一处。 |
| [工作树隔离与复用](#工作树隔离与复用) | 多份改动分开评审，合回后还能让原来的子代理接着改。 |
| [重载与重启恢复](#重载与重启恢复) | 热重载后继续巡检，冷重启后核对中断的任务和工作目录。 |
| [批量编排](#批量编排) | 同一套流程并行处理多项任务，先做完的先进入下一步。 |

<div align="center">

## 特性详解

</div>

### 主代理工具白名单

调度模式默认把读写文件、检索源码和执行命令的工作交给子代理。主模型看不到这些工具的参数定义，直接调用也会被插件拦截。

![调度面板左侧配置子代理，右侧的 Allowed Tools 控制主代理可用的工具](docs/images/v2/dispatch.png)

主代理能参与到哪一步，取决于右侧的 **Allowed Tools**。比如，主代理可以亲自查阅源码，却不能修改文件或运行命令。关闭调度模式后，原会话就能恢复常规操作。

调度模式默认开启，放行 10 个基础工具及已注册的团队任务板工具。[查看主代理工具白名单](docs/configuration.zh.md#主代理工具)

### 按任务分配模型

同一个项目里，擅长视觉设计的模型未必适合审查代码。「情形路由」让每类任务有自己的模型、思考强度和 Agent Preset。主代理根据情形说明选择模型，当前消息里明确指定的模型优先。

<p align="center">
  <img src="docs/images/v2/scenario.png" width="680" alt="自定义情形「美术设计」已启用，使用 minimax-m4 和 worker-PTC 预设">
</p>

插件内置了复杂调试、文档撰写、测试验收等 6 种情形，也支持自定义。图中的「美术设计」就单独选用了 `minimax-m4` 和 `worker-PTC` 预设。

情形路由默认关闭，可在[模型与情形设置](docs/configuration.zh.md#模型与情形)中逐条启用。没有匹配的情形时，子代理使用与 DSH 同步的默认模型；默认模型留空时跟随父模型。

遇到流中断或超时，插件默认用原模型最多重试 2 次。[异常恢复设置](docs/configuration.zh.md#异常恢复)中的模型回退默认关闭。开启后，每条情形可以沿用默认备用列表、指定自己的列表，或禁止回退。

### 后台巡检与纠偏

子代理反复执行同一条命令，或做完本职工作后又追查无关问题，往往要等交付时才会被发现。插件默认每 600 秒执行一次确定性零 Token 扫描（每个子代理最多通知 3 次），提供 150 字正文摘录与最近 7 次工具轨迹。详见[后台巡检设置](docs/configuration.zh.md#后台巡检)。

主代理收到进度报告后，可以发消息调整方向，也可以中止任务。读取和汇总日志本身不调用模型，主代理判断和回复时才会产生相应的模型用量。

> <details open>
> <summary>实录：第 5 次巡检时，界面验证已经做完了</summary>
>
> 任务已运行约 30 分钟。上次巡检后，子代理又调用了 15 次工具。悬浮面板已经测完，它却开始追查一处配置变化。
>
> ![第 5 次巡检报告显示子代理仍在运行，新增了 15 次工具调用](docs/images/v2/patrol.png)
>
> 主代理直接通知它停止额外排查，清理测试环境，并分别列出实测结果和未覆盖项。
>
> ![主代理发出纠偏消息，工具回执确认已送达](docs/images/v2/correction.png)
>
> </details>

### 写入范围协调

在共享目录或非 Git 项目里，子代理通过 `writeScope` 声明要改哪些路径。只要两个任务申请的范围重叠，插件就会在后一个任务启动前拒绝申请。

主代理可以追加运行中任务的写入范围。插件检查租约冲突，DSH 管理文件访问和沙箱审批。

### 工作树隔离与复用

在 Git 仓库里，每个写任务默认使用独立工作树。即使两个子代理同时修改同一个文件，也能分别保留各自的版本。**子代理交付不等于合并**。主代理可以查看差异，决定合回、退回修改或丢弃。合并遇到冲突时，工作树会保留下来。

单项委派合回后，插件默认保留工作树。需要补测试或继续修改时，只要原来的子代理仍可复用，就能接着上一轮的上下文工作。

插件默认按需复用子代理，闲置 5 分钟后归档。[子代理和目录设置](docs/configuration.zh.md#子代理和目录)可调整归档时限和合回后的清理方式。

> <details open>
> <summary>实录：同一棵工作树从合回到可复用</summary>
>
> 工作树 `wt-fa4a58e6` 的改动已经进入主线。回执中的 `deleteAfterMerge: false` 表示合回后保留目录。
>
> ![工作树合回成功，保留原目录](docs/images/v2/merge.png)
>
> 列表里，同一棵树的状态变成了 `synced`。它表示合回时工作树与主线一致，不代表子代理仍在运行。
>
> ![合回后的工作树列表，两棵工作树均为 synced](docs/images/v2/synced.png)
>
> 再次唤醒前，插件会把干净的工作树更新到最新主线。如果还有未提交的改动或未合回的提交，插件会停止同步，保留现场。
>
> </details>

### 重载与重启恢复

插件热重载时，正在运行的子代理保持连接，后台巡检继续。彻底退出 DSH 再打开时，插件会根据宿主保存的记录核对委派和工作树。确认子代理已停止后，才会释放它占用的写入范围。

宿主存储不可用时，记录只保存在内存里。**冷重启不会自动续跑中断的任务。**

### 批量编排

一批任务都要经过检查、修改和复核时，`orchestrate` 可以为每个阶段指定不同的模型和输出格式。各条目独立推进，同一条目在隔离模式下跨阶段复用工作树；整批结束后，符合条件的成功阶段还能受控复用，详见[批量参数与结果回收](docs/tools.zh.md#批量编排)。

```mermaid
flowchart LR
  A[文件 A] --> B[检查] --> C[修改] --> D[复核]
  E[文件 B] --> F[检查] --> G[修改] --> H[复核]
```

文件 A 可以在文件 B 还没检查完时进入修改阶段。单项失败不阻塞其他条目，结果按原清单顺序汇总。

每批最多 64 个条目、8 个阶段，默认并发 3 路，最多 16 路。[批量编排参数与示例](docs/tools.zh.md#批量编排)

<div align="center">

## 安装方式

</div>

> [!IMPORTANT]
> **插件自 v2.1.0 起面向 DSH `>=0.4.0-alpha.1 <0.5.0-0`** 和 Node.js 22 或更高版本。

<details>
<summary>查看插件与 DSH 版本兼容表</summary>

| 插件版本 | DSH 版本范围 |
| --- | --- |
| v2.1.0 | `>=0.4.0-alpha.1 <0.5.0-0` |
| v2.0.0 至 v2.0.4 | `>=0.3.0-rc.1 <0.4.0-0` |
| v1.2.1 至 v1.2.3 | `>=0.2.2-rc.2 <0.2.3-0`、从 `0.2.3-alpha.1` 开始的 `0.2.3-alpha.*`、`>=0.3.0-0 <0.4.0-0` |
| v1.1.5 至 v1.2.0 | `>=0.2.2-rc.2 <0.2.3-0`、从 `0.2.3-alpha.1` 开始的 `0.2.3-alpha.*`、`0.3.0-alpha.1` |
| v1.0.0 至 v1.1.4 | `>=0.2.2-rc.2 <0.2.3-0` |
| v0.8.0 至 v0.8.2 | `<=0.2.2-rc.1`，旧包名 `dsh-orchestrator` |

</details>

### 方式一：DSH 图形界面

打开 DSH 插件页，选择「添加插件 → 安装第三方插件」。以下三项任选一项，推荐使用 GitHub 地址或 npm 包名：

```text
https://github.com/SShiRkiT/dsh-orchestrator
github:SShiRkiT/dsh-orchestrator#main
@sshirkit/dsh-orchestrator
```

### 方式二：命令行（CLI）

`--profile` 指定插件安装到哪份 DSH 配置。按实际使用的配置选择 `desktop` 或 `web`，自定义配置请替换为对应名称。GitHub 和 npm **只需选一个来源，执行一条命令**。

**Desktop（`desktop`）**

```bash
# 从 GitHub 安装
dsh plugin --profile desktop add https://github.com/SShiRkiT/dsh-orchestrator
```

```bash
# 或从 npm 安装
dsh plugin --profile desktop add @sshirkit/dsh-orchestrator
```

**Web GUI（`web`）**

```bash
# 从 GitHub 安装
dsh plugin --profile web add https://github.com/SShiRkiT/dsh-orchestrator
```

```bash
# 或从 npm 安装
dsh plugin --profile web add @sshirkit/dsh-orchestrator
```

> 首次安装或更新客户端后，若输入栏右侧没有出现「调度模式」，请检查插件是否装在当前配置中，再完全退出并重启 DSH。

从 v1.x 升级时，DSH 已设置的默认子代理模型优先。未设置时，插件会尝试迁移旧版的服务商和模型组合。[升级说明与常见问题](docs/compatibility.zh.md#从-v1x-升级)

## 插件配置项

调度面板默认修改全局设置。开启「仅当前会话」后，面板会为本会话保存一份独立配置。关闭并确认后，这份配置会被删除，当前会话恢复全局设置。

[全部 25 个配置项与默认值](docs/configuration.zh.md) · [调度面板使用指南](docs/guide.zh.md) · 独立右侧栏组件「调度原话与交付」（`orchestrator-digest`）可在 DSH 插件页单独启停。

## Star History

[![Star History Chart](https://api.star-history.com/chart?repos=sshirkit/dsh-orchestrator&type=date&legend=top-left)](https://www.star-history.com/?repos=sshirkit%2Fdsh-orchestrator&type=date&legend=top-left)
