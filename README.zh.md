<div align="center">

*Start from 28th October*

<div align="center">

# dsh-orchestrator  

###### 支持语言 : 
## 简体中文 | [English](README.md)

</div>

#### **主代理模型规划 + 子代理模型隔离执行 —— DeepSeek Harness 的「调度 · 监管 · 协调 · 汇总」主从编排插件**

![dsh-orchestrator 像素风封面](docs/images/hero-banner.png)

[![version](https://img.shields.io/github/v/release/SShiRkiT/dsh-orchestrator?label=version&color=4176E6&style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator/releases/latest)
[![dsh-plugin](https://img.shields.io/badge/DeepSeek%20Harness-dsh--plugin-4176E6?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![platform](https://img.shields.io/badge/platform-Web%20GUI%20%7C%20Desktop-5c6bc0?style=flat-square)](https://github.com/SShiRkiT/dsh-orchestrator)
[![node](https://img.shields.io/badge/node-%3E%3D22-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![module](https://img.shields.io/badge/module-ESM-F7DF1E?style=flat-square&logo=javascript&logoColor=black)](package.json)
[![license](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/SShiRkiT/dsh-orchestrator?style=flat-square&logo=github)](https://github.com/SShiRkiT/dsh-orchestrator/stargazers)
[![npm](https://img.shields.io/npm/v/@sshirkit/dsh-orchestrator?color=cb3837)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)
[![npm 累计下载量](https://img.shields.io/npm/d18m/@sshirkit/dsh-orchestrator?style=flat-square&label=downloads)](https://www.npmjs.com/package/@sshirkit/dsh-orchestrator)

[插件特点](#插件特点与能力补齐) · [核心优势](#七大核心优势) · [工具速查](#工具速查) · [安装与兼容](#安装与环境要求) · [面板与配置](#调度面板与配置说明) · [参与贡献](#参与贡献)

</div>

**dsh-orchestrator** 是面向 DeepSeek Harness（DSH）本地研发会话的主从编排插件：用硬门禁让**主代理**专心负责理解需求、拆分任务、过程把关与最终验收，让**子代理**在隔离环境里并行承担具体施工。

---

 https://github.com/user-attachments/assets/f540b545-c697-4bbc-abb2-d55f74041172

> [▶ 查看B站版本 (可以的话帮忙点个赞, 谢谢了ヽ(・∀・)](https://www.bilibili.com/video/BV1b7yBznEM9/)

---
<div align="center">

# 插件特点与能力补齐



它与 DSH 原生协作能力和平共存，重点为你补齐高强度研发最容易踩坑的四件事：
</div>

 **管住主模型，只动脑不打杂**  
>硬性收起主模型的读写和终端工具，防止强模型聊着聊着亲自下场翻代码、改文件  

 **独立工位隔离施工，验收后再合回**：  
>写任务默认在各自的 Git 临时目录中并行干活，不碰你当前工作区，不擅自合并到主分支。 

 **过程自动巡检，交工显式评审**：
> 后台定时查看运行中的子代理。卡壳或跑偏时，主代理可用 `send_message` 纠偏。\
> 交工后用 `worktree_manage` 查看隔离工作树的改动，再决定合回或丢弃。

 **批量活与多步流水线一键并行跑**：  
>同类批量或串联多步骤任务无需手写脚本，填好清单和步骤即可按并发上限自动推进，单条报错互不拖累

---

<div align="center">

# 七大核心优势

</div>

### 1. 调度模式面板 : 管住主模型，专心规划不打杂

![调度模式面板](docs/images/dispatch-panel.png)

- 左栏配置默认子代理和情形路由，点击「子代理行为」摘要旁的「设置」调整复用与巡检。右栏选择主代理工具，右栏顶部的「更多」保留主代理协同开关。
- 本插件直接给主模型上双锁——不该它碰的工具既看不见也调不了，只能专注拆解任务、派活、盯进度和把关

  **执行工作默认交给子代理。关掉总开关就能恢复 DSH 原样，不需要重开会话。**
  - 默认放行 8 个基础工具，不含 `compress`
    > `delegate`、`orchestrate`、`delegate_status`、`worktree_manage`、`send_message`、`interrupt_agent`、`todo_write`、`ask_user_question`
  - 按开关自动放行原生团队任务板
  （`team_task_*`）；
  - 其余读写、检索和终端工具默认收起，随时可在面板右侧勾选增减。  

 ## <div align="center"> <p style="color: #C6FFD5"> 禁用工具会顺便禁用tool的schema注入 <br>因此主代理压根看不见被禁用的tools<br> _~~还能省点token~~_</div>




### 2. 自定义情形模型路由工作台

**自定义情形模型路由工作台**：左栏中部「**启用自定义情形模型路由**」采用开关行与可点击摘要条，点击后打开主从分栏工作台弹窗：
  - 提供 **6 项内置预设** 与自定义情形（最多 **64 条**），支持逐条覆盖模型、思考强度和 Agent Preset；
  - 主面板按「模型名（含可选 PTC 徽标）· 思考强度 · 情形标签」分三列展示。编辑区右侧始终显示「情形标签」。预设情形自动生成只读短标签；自定义情形可编辑标签，留空时摘要显示「自定义标签」。标签不进入提示词；
  - 仅自定义情形显示「已保存情形」。「保存自定义情形」只保存说明和标签。点击下方的「应用情形」，从列表中选择一项填入当前路由。模型、思考强度和 Agent Preset 保持不变。未选模型时可先填写草稿；
  - 副本保存在当前客户端的同源本地存储中。删除路由或重置会话不会删除副本，清除站点数据会删除副本。不同设备或不同站点地址不共享副本；
  - 启用后，插件在每次委派前自动将路由表注入主代理系统提示词：
    - 仅在主代理判断任务属于该情形时选用对应子代理，否则走默认子代理配置；
    - 用户当前消息显式指定仍优先。

> _默认作为插件全局配置跨所有工作区生效，开启「**仅当前会话**」后切换为当前会话独立配置_

![自定义情形模型路由工作台](docs/images/scenario-routing-dialog.png)

> 也可在 "提示词\AGENTS.md" 中指定 "本轮\本工作区" 的子代理模型

---

### 3. 每个任务单独开隔离目录，满意再合回

多个子代理同时改代码，最怕互相覆盖或弄乱你正在写的工作区。  
在 Git 仓库中，插件会默认给每个写任务拉出一个独立的临时工作目录。  
干完活也不会擅自合进主分支，必须等你或主模型看过改动、确认满意，再显式合并或直接丢弃。

> 由 `worktree_manage` 负责查看列表、审阅改动、合并（支持 `merge` / `squash` / `ff-only`）、丢弃与清理；  
> 支持按需切换「自动隔离 / 强制隔离 / 共享目录」。合回后默认删除隔离目录和分支。即使设置 `deleteAfterMerge: false` 保留目录，旧树仍锁定，不能直接发消息续跑。

---

### 4. 开工前协调写入范围

在非 Git 工作区或共享模式下，每个写任务通过 `writeScope` 声明修改范围。若实际路径重叠，插件会在启动前拒绝冲突的申请。写租约只协调声明范围，交工后由主代理另行验收。

> 随时调用 `delegate_status` 查看直属委派的运行状态、写租约状态及待评审的工作树。

---

### 5. 后台定时巡检

子代理干长活时，偶尔会卡在报错死循环里反复打转，或者跑偏目录，或者疯狂发散。  
插件会在后台按设定间隔翻看运行中子代理的工作记录，把近况合并成一条简短汇报推给主模型供主模型抉择，跑偏时会主动`send_message`一巴掌扇过去

> 翻看记录和汇总本身不花模型额度，只有在唤醒主模型做判断或纠偏时消耗少量主模型额度；  
> 通过 `send_message` 纠偏、`interrupt_agent` 止损，巡检间隔、次数上限或「无限巡检」均可在面板实时调整，并支持静默恢复 Todo 列表。

![巡检通知与纠偏示例](docs/images/patrol-notice.png)


---

### 6. 热重载不断联，冷重启可对账

遇到插件热更新时，正在跑的子代理保持连接，后台巡检继续运行。彻底退出 DSH 再打开时，插件根据宿主状态核对工作树、委派和写租约。确认子代理已停止后释放租约，状态不明时保留保护。

> 插件使用宿主存储恢复记录，存储不可用时退回内存模式。\
> 彻底重启后不会自动续跑已中断的任务。

---

### 7. 批量活与多步流水线，填好清单自动跑

遇到“把 20 个文件逐一检查 → 修改 → 复核”这类批量或多步骤任务，不用一遍遍手动派活。只要给出任务清单和步骤顺序，插件就按并发上限自动推进：哪个条目做完第一步立刻进第二步，不用干等最慢的那条；单条失败不会拖垮整批，还能要求每步严格按格式交卷。

> 由 `orchestrate` 驱动，支持 1–64 个条目 × 1–8 个阶段、1–16 路并发（默认 4），每阶段可选 JSON 格式校验；隔离模式下按条目自动分配并跨阶段复用独立目录，不进入后台巡检。

显式指定某个阶段的模型时，在对应的 `stages` 条目中成对传入 `provider` 和 `model`，可同时传入 `reasoning_effort`。每个阶段按 **阶段覆盖 > 顶层批次覆盖 > 面板默认子代理路由** 的顺序选择整组路由，不跨层拼接，也不从后备路由继承推理强度。仅当某个阶段需要回退到面板默认路由时，才要求面板已配置子代理模型；缺失时整批不会启动。

---

<div align="center">

# 工具速查

</div>

本插件只向主代理提供 4 个编排与验收工具（子代理看不到）：

| 工具 | 做什么用 | 常用参数 | 注意事项 |
| --- | --- | --- | --- |
| `delegate` | 异步派活，默认按需复用 | `prompt`、`description`、`writeScope`（写任务必填）、`readOnly`、`isolation`、`allowNewReason`、`cwd`、`provider` + `model`、可选 `team_task_id` | 仅 `strict` 在存在兼容候选时返回 `delegate-reuse-required` 和 `details.candidates`。确需新建时传非空 `allowNewReason`。运行中受后台巡检覆盖。 |
| `orchestrate` | 批量 / 多步骤流水线自动并行跑 | `items`（1–64）、`stages`（1–8，可配 `schema`）、`maxConcurrency`（1–16，默认 4）、`writeScope`、`readOnly`、`isolation`、`cwd`、可选顶层 `team_task_id`；顶层或单个阶段均可指定 `provider` + `model`，可选 `reasoning_effort` | 路由优先级：阶段覆盖 > 顶层批次覆盖 > 面板默认；各条目独立推进，隔离模式按条目复用目录，同步等待，不进后台巡检 |
| `delegate_status` | 查询直属委派，或编辑闲置直属子代理的下一轮配置 | `action`（默认 `query`，可选 `summary` 或 `edit`）、`childId`（`edit` 必填）、`includeCompleted`（`query`/`summary` 默认 `true`）、`limit`（1–64，默认 20）、`writeScope` / `readOnly`（**仅 `edit`**，至少传一项；`query`/`summary` 应省略） | `query` 查看运行、租约和工作树状态。`edit` 保存 `pendingNextTurn`，随后用 `send_message` 应用配置并唤醒同一个子代理。 |
| `worktree_manage` | 管理隔离目录或换树 | `action`（`list`/`inspect`/`merge`/`discard`/`prune`/`recheckout`）、`worktreeId` / `childId`、`strategy`（`merge`/`squash`/`ff-only`）、`autoStageDirty`、`deleteAfterMerge`、`force`、`dryRun` | `inspect` 实时查看差异、提交和脏状态，含未跟踪路径。合并冲突时保留工作树供评审。`recheckout` 仅用 `childId` 定位。 |

从 v1.0.4 起，用 `delegate_status` 传入 `{"action":"summary","limit":5}` 即可查看只读交付摘要。总数统计当前根会话仍保留的全部委派，每个编排阶段计一条，`limit` 只限制明细。即使后来又派发了 64 条，也能用 `childId` 精确查询。待评审项给出工作树 ID，已合回项给出记录的合回提交，投递结果未知项给出可核对的动作键。宿主已接收唤醒但尚待运行确认的委派单独列出。

`writeScope` 与 `readOnly` 仅用于 `edit`，`query` / `summary` 应省略。显式 `query` / `summary` 误带布尔 `readOnly` 和/或空 `writeScope: []` 时，会忽略这些字段、在结果顶部提示，并通过 `details.ignoredParams` 列出字段；不会修改配置，也不会按 `readOnly` 筛选。省略 `action` 却传编辑参数、传非空 `writeScope` 或非法类型时会拒绝，并提示移除字段，或改用 `action: "edit"` 与 `childId`。

**如何继续已合回的任务：** 先确认原树已合回，直属子代理仍驻留、已结算且空闲，未参与批次，没有写租约、待处理消息或未完成的投递。调用 `worktree_manage`，传入 `{"action":"recheckout","childId":"子代理 ID"}`。插件从当前源分支新建工作树并切换宿主执行目录，保留旧树锁定状态和提交记录，不自动唤醒。原树已丢弃、子代理已卸载、采用 `independent` 或宿主不能切换并核验目录时，换树会被拒绝，请新建委派。

换树成功后或复用未锁定的闲置子代理时，如需调整写范围或只读设置，先调用 `delegate_status` 并指定 `action: "edit"`，再用 `send_message` 唤醒同一个子代理。插件在投递前用 `replaceOwnerLease` 原子替换写租约。租约冲突会阻止投递，明确拒投时回滚租约替换并恢复待应用配置。投递结果不明时保留新租约保护，并阻止重复唤醒。

**交接后何时结束回合：** 调度开启且协同关闭时，主代理成功派发 `delegate` 或通过 `send_message` 完成交接后，等同批工具调用结束再正常结束回合。混合批次有失败时，宿主支持则补发纠错提示，否则查看工具结果，仅处理失败项。宿主缺少 `concludeTurn` 时降级为提示词等待，不保证自动结束回合。

`readOnly` 仅在当前会话开启「启用只读参数」时可用。将下一轮配置编辑为只读也受此开关控制。关闭时，做只读调研请传 `isolation: "shared"`，保留必填的 `writeScope` 声明，并在任务说明里明确禁止修改文件。

宿主根会话已开启原生「智能体团队协作」，且调度模式放行当前会话的 `team_task_create` 时，主代理可在派发复杂任务前建立共享目标，将工具返回的 `id` 作为 `team_task_id` 传给子代理（编排时传给每个阶段）。子代理可在 `team_task_get` 可用时读取目标作为参考；任务说明仍须自包含，共享目标不替代派发或写租约。

---

<div align="center">

# 安装与环境要求

</div>

| 项目 | 要求 |
| --- | --- |
| **宿主环境** | DeepSeek Harness Desktop / Web GUI |
| **宿主版本** | `>=0.2.2-rc.2 <0.2.3-0`、`0.2.3-alpha.*`（从 `alpha.1` 起）或 `0.3.x` 全系列（含预发布版） |
| **Node.js** | `>= 22`（内置于 DSH Desktop 运行时） |
| **插件形态** | Cordis 后端服务补丁（`cordis.patch.yml`）+ Web GUI 客户端扩展（`lib/client.js`） |
| **界面语言** | 中 / 英双语自适应（`zh-CN` / `en-US`） |

<div align="center">

# 版本兼容说明
</div>  

| npm 包 | 插件版本 | 适配的 DSH 宿主 | 说明 |
| --- | --- | --- | --- |
| `@sshirkit/dsh-orchestrator` | `v1.2.1` | `>=0.2.2-rc.2 <0.2.3-0`、`0.2.3-alpha.*`（从 `alpha.1` 起）、`>=0.3.0-0 <0.4.0-0` | DSH 版本检查接受所有 `0.3.x` 稳定版及预发布版，包括 `0.3.0-rc.1` 和后续补丁的 RC。 |
| `@sshirkit/dsh-orchestrator` | `v1.1.5` 至 `v1.2.0` | `>=0.2.2-rc.2 <0.2.3-0`、`0.2.3-alpha.*`（从 `alpha.1` 起）、`0.3.0-alpha.1` | 同一插件包自动适配两代工具注册表和模型目录，无需手动切换。 |
| `@sshirkit/dsh-orchestrator` | `v1.0.0` 至 `v1.1.4` | `>=0.2.2-rc.2 <0.2.3-0` | 已实测至 `0.2.2-rc.5`。升级到表中较新的 DSH 预发布版时，请同时升级插件。 |
| `dsh-orchestrator`（早期无作用域包） | `v0.8.0` – `v0.8.2` | **DSH `<= 0.2.2-rc.1`** | 暂时无法升级宿主时，请停留在 `v0.8.2`。 |

`v1.1.5` 已使用 DSH `0.2.2-rc.5`、`0.2.3-alpha.1` 至 `alpha.4` 和 `0.3.0-alpha.1` 的 npm 模块验证工具注册与过滤。`0.2.3-alpha.3` 开始使用新工具注册表，`alpha.4` 才迁移模型目录。新版注册表均已验证原生工具和 PTC 绑定；以上是模块级验证，不代表完整桌面端实测。

`wait_agent` 默认不放行。任务完成由事件通知，巡检在后台运行；确有需要时可在面板手动勾选。

<div align="center">

# 安装方式
</div>

**方式一：DSH GUI 安装**

在 DSH 插件页选择「**添加插件 → 安装第三方插件**」，填入以下任一有效标识（推荐第一种或 npm 包名）：

```text
https://github.com/SShiRkiT/dsh-orchestrator
github:SShiRkiT/dsh-orchestrator#main
@sshirkit/dsh-orchestrator
```

**方式二：CLI 安装**

```bash
# 从 GitHub 安装
dsh plugin --profile desktop add https://github.com/SShiRkiT/dsh-orchestrator
# 或从 npm 安装
dsh plugin --profile desktop add @sshirkit/dsh-orchestrator
```

> 首次安装或更新客户端扩展后，如果输入栏右侧未显示「调度模式」面板，请完全退出并重启 DSH 客户端。

---

<div align="center">

# 调度面板与配置说明

</div>

## 输入栏右侧「调度模式」面板

面板自动跟随 DSH 语言切换中 / 英文，总宽 `734px`、左栏 `500px`，左栏分为三段，提供免重启的实时控制项：

- **启用调度模式**可切换主代理工具白名单闸门，已打开的会话立即跟随生效。
- **默认子代理模型 / 思考强度 / Agent Preset**位于左栏顶部，按 `3:2:3` 三联紧凑排布，模型支持关键词搜索，Agent Preset 名单来自宿主 `agentPresets.list`；留空继承主代理 Preset，可组合主代理普通模式与子代理 PTC 模式。从下一次派发生效，任务或阶段仍可显式覆盖；主代理模型由 DSH 原生选择器管理。
- **自定义情形模型路由**位于左栏中部。点击摘要条打开弹窗，左侧列出模型和情形标签，右侧可选择 6 项内置预设之一或填写自定义情形说明，并设置模型、思考强度和 Agent Preset，最多支持 64 条路由。全局模式跨工作区通用，会话模式按会话隔离。启用后，每次委派前将路由表注入主代理系统提示词，由主代理判断是否适用。未匹配时使用默认子代理配置，用户当前消息中的明确指定仍优先。
- **子代理行为 → 设置**位于左栏底部。弹窗默认显示当前复用策略，点击策略行可展开或收起三个选项。归档时限以分钟为单位，设为 0 关闭自动归档；独立派发时不可编辑。巡检间隔和次数分行设置。开启无限巡检后，次数框显示「无限次数巡检」；关闭后恢复原次数。弹窗还可设置上下文继承、只读参数和平级询问。
- **右侧 `Allowed Tools` 列表**支持搜索、勾选、重置白名单和显示工具来源。插件会利用已知的第三方注册信息补全来源，但不能保证识别所有工具。信息不足或跨作用域归属冲突时显示未知，不影响授权。

右栏顶部的「**仅当前会话**」开关适用于整个面板。开启后，当前设置保存为会话快照，之后的修改也只保存到当前会话。快照包括调度、主代理协同、复用策略、闲置阈值、隔离、历史继承、只读参数、平级询问、子代理路由与预设、情形路由、巡检和工具白名单，不含 `mainRoute`。完整旧快照读取时补齐缺少的策略默认值，缺少 `workerAgentPreset` 时使用空字符串，缺少 `delegateInheritContextEnabled` 时保持关闭，不改写磁盘；仅保存白名单的旧记录仍继承全局默认。

会话模式保留全局配置不动；自定义情形路由在没有会话覆盖时继承全局路由表。关闭「仅当前会话」时会弹出二次确认对话框，确认后才弃用并清空当前会话的所有独立设置，恢复继承全局默认；取消或按 `Esc` 保持不变。若会话存储不可用，开关会禁用，仍可明确选择编辑全局设置。

在「**更多**」中可切换「主代理可协同工作」（测试中）。以下说明涵盖工作树隔离与「子代理行为」中的相关开关：

- **默认启用 Git Worktree 隔离**（`worktreeIsolationEnabled`，默认 `true`）控制 `isolation: "auto"` 下 Git 写任务的隔离行为。
- **新建 delegate 子代理时继承主会话历史**（`delegateInheritContextEnabled`）：默认关闭，从下一次新建 delegate 子代理起生效，仅复制已完成轮次（本轮信息由任务提示携带）。因官方原生 subagent_fork 不支持在调整子代理模型或 Agent Preset 后同源 fork 主代理上下文（本插件在创建时补齐了跨模型切换，但指定独立 Agent Preset 时仍会自动改走 spawn 不继承历史），加上主/子代理工具表变动以及切换非主代理模型，主代理 KV cache 必定不命中，大上下文请慎用。宿主不支持 fork 时会拒绝新建，可关闭后重试。「仅当前会话」关闭时修改跨工作区的全局默认，开启时只修改当前会话快照；复用已有子代理的 `send_message` 和 `orchestrate` 不受影响。首轮没有可复制的已完成历史。继承的历史会发给所选子模型或服务商并增加输入 Token 成本；原生工具的可见性及授权规则继续生效。
- **启用只读参数**（`readOnlyEnabled`，默认 `false`）控制 `delegate` 和 `orchestrate` 是否显示、接受 `readOnly`。关闭时，模型会被引导使用 `isolation: "shared"` 做无需隔离的只读调研。开启时建议同时打开「允许平级询问」。
- **允许平级询问**（`peerReadOnlyConsultEnabled`，默认 `false`）让同一会话内同父子代理共享已读文件索引，并用 `send_message` 互相咨询。索引仅含路径和位置，但索引变化时注入的新摘要和咨询回复可能增加上下文开销。主代理会过滤已识别的平级咨询转发。

在新会话输入栏居中（Hero 布局）时，调度面板会避开顶部导航栏，按视口内可用空间自动向上或向下展开，减少截断。

## 插件详情页内联设置

在 DSH「插件页面 → 已安装插件」中点击 `@sshirkit/dsh-orchestrator` 插件卡片，或点击下方 `orchestrator` 行，即可内联编辑全局调度设置。修改与对话栏调度浮层实时同步。

## 详细说明展示

「调度模式」浮层、「子代理行为」和「更多」弹窗与插件详情页共用「详细说明展示」设置。复用策略与闲置归档时限的说明也随模式切换，默认为极简：

- **极简**：隐藏静态描述与 `?` 按钮，保留全部控件、计数与实时提醒；
- **气泡**：在标题旁提供悬浮或聚焦的 `?` 提示，按 `Esc` 仅关闭气泡，不关闭面板；
- **展开**：在标题与选项下方常驻分段展开说明，并按中英文句号、分号拆分为一句一行，便于扫读长说明。

三档偏好保存在浏览器 `localStorage`，刷新后仍然保留，并在同时打开的面板之间实时同步。

## 配置项速查表

以下用户可配参数均为 `volatile` 动态热配置，修改后无需重启 DSH（执行门禁每次调用重读、工具面下一次请求生效、子代理路由下一次派发生效）：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 调度模式总开关。关闭后一键恢复宿主原生工具面；`delegate` / `orchestrate` 仍禁用，已绑定巡检回合的硬禁仍优先。 |
| `worktreeIsolationEnabled` | `true` | 控制 `isolation: "auto"` 下是否为 Git 写任务创建独立 Worktree。非 Git 工作区使用共享模式，由写租约协调声明范围。 |
| `delegateInheritContextEnabled` | `false` | 默认关闭，从下一次新建 delegate 子代理起生效，仅复制已完成轮次（本轮信息由任务提示携带）。因官方原生 subagent_fork 不支持在调整子代理模型或 Agent Preset 后同源 fork 主代理上下文（本插件在创建时补齐了跨模型切换，但指定独立 Agent Preset 时仍会自动改走 spawn 不继承历史），加上主/子代理工具表变动以及切换非主代理模型，主代理 KV cache 必定不命中，大上下文请慎用。宿主不支持 fork 时会拒绝新建，可关闭后重试。可用会话快照覆盖全局默认。 |
| `readOnlyEnabled` | `false` | 开启后 `delegate` / `orchestrate` 可使用 `readOnly`。关闭时隐藏并拒绝该参数，模型会获得使用共享工作区做只读调研的提示。 |
| `peerReadOnlyConsultEnabled` | `false` | 开启后同一会话的平级子代理可共享已读文件索引，并通过 `send_message` 咨询。 |
| `childReusePolicy` | `adaptive` | 按需（`adaptive`）允许相关任务续跑或直接新建。优先（`strict`）仅要求优先复用路由、预设、隔离和目录兼容且可安全唤醒的闲置直属子代理。独立（`independent`）禁止手工唤醒已结算委派。三种策略均不能复用已归档代理，不影响运行中补充消息和自动重试。 |
| `childIdleTimeoutMinutes` | `0` | 从最近一次运行结束起计时，达到指定分钟数（正整数，最多 525600）即逻辑归档。保留历史、交付和工作树，但不能手工唤醒、编辑下一轮或换树复用。`0` 停止新增归档；延长或关闭时限都不会恢复已归档代理。可参考上游提示缓存有效期（TTL）设置，计时只是近似，不探测实际命中。 |
| `mainAgentCollaborationEnabled` | `false` | 主代理协同（测试中）。开启后仍优先派发，但不在交接后自动结束回合。默认名单增加读写、检索和命令工具；自定义名单优先，写冲突保护和宿主权限仍生效。 |
| `allowedTools` | 未配置（默认 8 项基础工具；`allowAgentTeam: true` 时自动追加已注册的 4 项原生 Team 工具） | 主代理显式工具白名单。显式数组（包括 `[]`）会**替换**默认名单。关闭「仅当前会话」开关时，右侧 `Allowed Tools` 列表的改动实时写入此项。 |
| `allowAgentTeam` | `true` | 只控制调度模式下主代理能否调用原生 Team 任务板工具（`team_task_*`），不切换宿主「智能体团队协作」模式。设为 `false` 时优先于会话和全局白名单。宿主根会话已开启原生 Team 且会话放行 `team_task_create` 时，主代理可建立共享目标并用可选 `team_task_id` 传给子代理读取。 |
| `workerProvider` | `""` | 子代理默认路由 Provider。未命中任何显式路由覆盖时，必须同时配置此项和 `workerModel`；不会回退到主模型。 |
| `workerModel` | `""` | 子代理默认路由 Model；约束同上。 |
| `workerReasoningEffort` | `""` | 子代理默认推理强度；留空则由所选子代理模型自行决定默认值。 |
| `workerAgentPreset` | `""` | 子代理默认 Agent Preset ID；留空继承主代理 Preset，情形路由及单次 `delegate` / `orchestrate` 的 `agent_preset` 可覆盖，`"inherit"` / `"__inherit__"` 可强制继承。指定独立 Preset 时 `delegate` 自动走 `spawn`，不继承历史。 |
| `scenarioRoutingEnabled` | `false` | 是否全局启用子代理自定义情形模型路由（跨所有工作区通用；开启「仅当前会话」时由会话独立设置覆盖）。 |
| `scenarioRoutingEntries` | `[]` | 全局自定义情形模型路由表（条目含 `scenario`、`provider`、`model` 及可选 `reasoningEffort`、`agentPreset`、`scenarioLabel`，最多 64 条）；`scenarioLabel` 仅用于展示，`agentPreset` 留空跟随默认子代理，`"__inherit__"` 强制继承主代理 Preset。 |
| `superviseEnabled` | `true` | 子代理后台旁路巡检总开关（位于宿主插件设置卡片）。 |
| `superviseIntervalSeconds` | `600` | 旁路巡检间隔（秒），范围 `10–86400`，运行中修改立即生效。 |
| `superviseMaxNoticesPerChild` | `3` | 每个子代理最多触发的巡检通知次数（`0–20`）。未开启无限巡检时，`0` 表示关闭巡检。 |
| `superviseUnlimited` | `false` | 无限次数巡检开关。开启后忽略 `superviseMaxNoticesPerChild` 上限（含 `0`），持续按间隔巡检直至子代理停止、交付或结束。 |
| `superviseNotifyOnNoProgress` | `false` | 子代理日志无新活动时是否仍然发送巡检通知（位于宿主插件设置卡片；开启 `superviseUnlimited` 时等效于始终通知）。 |
| `restoreTodoOnSupervision` | `true` | 巡检时按有效快照静默补写 `todo/write` 恢复 Todo UI 状态，不增加模型历史、不消耗模型 Token（位于宿主插件设置卡片）。 |

> 注：配置架构中另含 `toolCatalog` 字段，系插件运行时自动发布的**内部只读工具目录镜像**（用于向 Web 面板同步宿主当前已注册工具清单），无需手动编辑。主代理模型直接由 DSH 原生模型选择器管理。

---

<div align="center">

# 参与贡献

</div>

本项目先维护中文版，再同步英文版。以下文档涵盖项目术语、贡献流程与社区支持：

- 项目术语表 [`GLOSSARY.md`](docs/GLOSSARY.md)
- 版本发布说明 [`docs/releases/`](docs/releases/)
- 贡献指南 [`.github/CONTRIBUTING.md`](.github/CONTRIBUTING.md)
- 行为准则 [`.github/CODE_OF_CONDUCT.md`](.github/CODE_OF_CONDUCT.md)
- 安全策略与漏洞私密报告 [`.github/SECURITY.md`](.github/SECURITY.md)
- 支持与求助 [`.github/SUPPORT.md`](.github/SUPPORT.md)
- 无障碍说明 [`.github/ACCESSIBILITY.md`](.github/ACCESSIBILITY.md)

<div align="center">

# License

</div>

[MIT](LICENSE) © 2026 [SShiRkiT](https://github.com/SShiRkiT)
