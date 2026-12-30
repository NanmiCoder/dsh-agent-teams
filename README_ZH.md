<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="dsh-agent-teams 把一个 DeepSeek Harness 会话变成可协作的多智能体团队">
</p>

<p align="center">
  <sub>上游项目徽章——不代表本 fork 的包或发布。</sub><br>
  <a href="https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams"><img src="https://img.shields.io/npm/v/@nanmicoder/dsh-agent-teams?style=flat-square&amp;color=5B4CF0" alt="上游 npm 版本"></a>
  <a href="https://dshfind.com/zh/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://img.shields.io/badge/%E7%94%B1%20dshfind-%E6%8E%A8%E8%8D%90-FFD700?style=flat-square" alt="由 dshfind 推荐"></a>
  <a href="https://dshfind.com/zh/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?lang=zh" alt="dshfind 评分"></a>
  <a href="https://dshfind.com/zh/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?metric=downloads&amp;lang=zh" alt="dshfind 下载量"></a>
  <a href="https://atomgit.com/NanmiCoder/dsh-agent-teams"><img src="https://atomgit.com/NanmiCoder/dsh-agent-teams/star/new_badge.svg" alt="AtomGit"></a>
</p>

## Fork 构建：DSH 0.4.1 与 v0.3 团队运维

这是 `trung1560x2/dsh-agent-teams` 的 fork。当前版本 **0.3.2** 是面向 DSH `0.4.1-alpha.1`（预览版）的最终修正本地构建实验性补丁发布，从 fork 的 [v0.3.2 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2) 分发，源码标记为 `v0.3.2`。它保留已恢复的全局 **Teams** 侧边栏入口与 **AgentTeams** 输入框按钮、在上游 PR #414 的 0.4 工作区根目录修复之上实现的预览宿主兼容，以及此前的 fork 功能：仅填入草稿的起点模板、成员观测与整队暂停/恢复/停止、角色工具预设、有界重试、并发上限和检查点恢复。v0.3 更新新增：队长也可将团队保存为模板的持久模板库、按成员的消息/停止/重试控制、可选的 token/成本/时间预算与停滞告警、可选的 Git 工作树与受守卫的本地集成、审批与审计安全策略，以及带显式恢复写回围栏的持久元数据恢复检查点。**这不是上游 npm 发布**，此 fork 版本也未发布到 npm；npm 包和插件页的“刷新”按钮指向上游包，不是此构建。fork 变更、验证证据与限制见 [FORK_NOTES.md](./FORK_NOTES.md)，细节见 [v0.3.2 发布说明](./release-notes/v0.3.2.md)。**此发布序列中较早的归档已被取代，请勿安装：** 其不可变标签与资产保持原样。[历史 v0.3.0 说明](./release-notes/v0.3.0.md)早于 Windows 工作区别名丢失更新修复；[历史 v0.3.1 说明](./release-notes/v0.3.1.md)包含该修复，但仍受 Windows 上偶发的并发 Git 工作树创建竞态影响。请安装 **0.3.2**：它在 Node 进程内串行化同一仓库的 Git 管理操作，是本系列最终修正补丁。本 fork 的 **Fork CI** 只构建、验证并上传 workflow artifact，从不发布或部署。托管 Actions 运行独立于本发布记录的本地验证。

## 一句话，拉起一支协作团队

`dsh-agent-teams` 把当前 DeepSeek Harness 会话变成队长：自动拆解任务与依赖、分工给专业子 Agent，协作完成后汇总交付。

相比 DSH 自带子 Agent，它多了 3 件事：

- **先审后跑**：默认先生成成员阵容和任务依赖图，点 **确认并启动团队** 后才创建子会话并派工。
- **依赖自动调度与成员直连**：前置任务一完成自动解锁下一步，成员之间可直接互发消息，不用事事绕队长中转。
- **异构模型与原生实时面板**：按角色分配不同模型，在原生「团队协作」标签页实时看进度、依赖图与历史归档。

## 安装此 fork 构建

此 fork 构建以 `.tgz` 及匹配的 `.sha256` 从 fork 的 [v0.3.2 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2) 或 fork 的 Git 源分发，**不通过 npm 发布**。版本 **0.3.2** 未发布到 npm；请不要使用上游 npm 精确版本或插件页的“刷新”按钮安装此 fork。此 fork 的验证目标为 DSH `0.4.1-alpha.1`（预览版）；验证证据与限制见 [FORK_NOTES.md](./FORK_NOTES.md) 与 [v0.3 验证证据](./docs/v0.3-verification-evidence.md)。

### 使用 Fork CI 产物或本地构建包

1. 从 [v0.3.2 fork 发布](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2) 下载 `nanmicoder-dsh-agent-teams-0.3.2.tgz` 及其 `.sha256`；或从成功的 [Fork CI 运行](https://github.com/trung1560x2/dsh-agent-teams/actions) 下载 `dsh-agent-teams-fork-<commit-sha>` artifact zip，并解压出 `dsh-agent-teams-fork.tgz` 与其 `.sha256` 文件（workflow artifact 保留 14 天）。修正后的 0.3.2 归档由通过本地构建、类型检查、完整验证门禁与产物戳检查的源码构建；候选提交与带标签修订的托管 Fork CI 结果另行记录在 [FORK_NOTES.md](./FORK_NOTES.md)。workflow artifact 不保证与发布归档逐字节相同。也可以从已打标签的 fork 检出处本地构建：

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm pack
   ```

2. 按[产物校验与安装说明](./FORK_NOTES.md#ci-and-release-artifacts) 将发布包或 CI 归档与 `.sha256` 核对，或记下本地生成的 `.tgz` 路径。
3. 在 DSH Desktop 打开 **插件**，如已安装旧的上游 `dsh-agent-teams` 条目请先移除，再点击 **添加插件** 选择 `.tgz`。不要对 `desktop` profile 使用解压后的 CLI。若入口未显示，请刷新页面或重启应用；既有团队保留在工作区 `.agent-teams` 状态中。

### 从 fork 的 Git 源安装

修正后的 v0.3.2 源码发布在 fork 的 `v0.3.2` 标签。如果你的 DSH 版本支持在 **插件 → 添加插件** 中填写 Git 源，可填写 `https://github.com/trung1560x2/dsh-agent-teams`；宿主的 Git 支持与 ref 选择决定实际获得的提交。Git 安装不是经过验证的归档，也不支持 DSH 原生在线更新按钮。如需可复现的 fork 构建，请优先使用 `v0.3.2` Release 附带的已校验 `.tgz`。

### 上游 npm 包（不是此 fork）

上游 NanmiCoder 项目独立在 npm 发布自己的[上游 npm 包](https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams)。安装上游包得到的是上游代码，不包含此 fork 的 v2/v3 改动。上游的宿主版本要求与安装命令见 [上游 README](https://github.com/NanmiCoder/dsh-agent-teams#readme) 及 Releases。

## 第一次使用

输入 `/agent-teams` 加上目标即可触发（也支持直接自然语言说「使用 AgentTeams …」，或通过 `--profile <名称>` 指定预设模板）：

```text
/agent-teams 审查 v0.5.3 之后的提交，分别从性能、安全和产品角度分工，最后输出一份汇总报告
```

1. **先看草案**：默认先落盘可编辑的成员阵容与任务依赖图并暂停，此时不会创建子会话或派工。
2. **确认启动**：可在面板微调模型和任务（或返回对话让队长修改），点击 **确认并启动团队**（CLI 中直接回复确认）后才正式调度。
3. **实时查看**：点聊天标题栏或回复卡片上的 **查看团队**，打开右侧「团队协作」标签页。点面板顶部的 **团队控制台** 可查看其他工作区和历史团队。关闭标签页不会停止团队。

<p align="center">
  <img src="./assets/readme/showcase.png" width="100%" alt="AgentTeams 瓷雾毛玻璃全新界面展示：对话卡片、执行前计划审查、原生「团队协作」工作台（Hero KPI、蓝图依赖图与双列成员网格）、深色模式自适应与暂停期热切换模型">
</p>

## v3 功能怎么用

- **可复用的模板库。** 在输入框工具栏或团队控制台打开 **模板**。三个起点模板仍只生成可编辑草稿；模板库还会列出保存在 `$DSH_HOME/agent-teams/templates.json`（可用 `templateStorePath` 覆盖）的自定义模板，不放在工作区内。队长可用 `agent_teams_save_template` 把现有团队保存为可复用快照，或保存显式定义；快照只保留目标、成员阵容、协议/提示词与种子任务图，会重映射任务 id，并剥离运行态、消息、输出、产物与凭据。列出、读取、删除模板与 `agent_teams_create_from_template` 也是队长工具。`create_from_template` 只把团队暂存为待审计划，不会批准或创建任何成员。内置模板只读（可复制后修改）；自定义条目可在模板库中新建、编辑、复制和删除，最多 100 个自定义模板。快照的密钥脱敏是基于模式的最佳努力；直接保存的定义按原样存储。详见[模板库契约](./docs/template-library-contract.md)。
- **按成员控制。** 在成员检查器中可直接给所选成员发消息、只停止该成员，或重试符合条件的失败/已取消任务或成员。**停止成员** 只取消该成员未完成的任务、排空其子代理后代、尝试打断其当前回合并入队一条持久通知；其他成员继续运行。`interrupted` 与 `notified` 只是如实布尔值，不代表模型一定读过通知。**重试** 会把同一负责人名下符合条件、失败或已取消的工作重置为新 attempt（attempt 计数只增不减，旧 attempt id 与旧结果失效）；前提是依赖已完成且没有团队运行态/质量门禁阻断，不符合条件的任务会被拒绝或跳过。可选 `request_id` 让消息/停止/重试幂等：每队只保留最新 100 条回执，相同请求直接重放而不重复修改；同一 key 配不同动作或载荷会返回冲突。同名的队长专属工具也提供这些控制。v2 的整队 **暂停/恢复/停止** 仍然保留。详见[成员控制契约](./docs/agent-controls-contract.md)。
- **预算、估算与停滞告警。** 可选的 `budgets` 按团队默认值和成员覆盖设置 token（未缓存输入、输出、缓存读取与缓存写入合计）、估算成本、墙钟时间，以及软/硬停滞计时器。**预算与用量** 视图显示已记录遥测相对各限额的状态。成本**只是估算**，只按你显式配置的 `modelRates` 计算，不查询厂商价格，也不是账单金额；未定价的部分会标为不完整下界，未配置费率则不估算。治理器按后台轮询（默认 2000 ms）评估；达到硬限额或停滞时，只为违规成员记录一条停止*提案/尝试*，通过已有的受守卫成员停止路径发送；它不是立即强杀，记录了停止尝试也不等于实时运行已经停止。详见[资源治理器契约](./docs/resource-governor-contract.md)。
- **可选的 Git 工作树与受守卫的集成。** `worktrees.enabled` 默认 `false`。启用后，调度器可为每个被选中的成员创建专属 Git 工作树与插件管理的分支，并让该子会话在其中工作；队长与未被选中的成员留在主检出。这只是工作目录隔离，**不是 OS 沙箱**：链接工作树共享仓库对象与引用，子进程仍可能访问绝对路径。检查点提交必须显式触发，且只在该成员自有分支上提交干净的工作；未提交的更改绝不会被自动提交或丢弃。集成分两步：先生成计划，再由你明确确认，只对已存在且未被检出的本地分支引用执行快进或干净合并；冲突、过期计划、已检出目标与非法目标都会拒绝且不产生部分改动。它不 push、不 fetch、不打标签、不发布，也不自动解决冲突。清理必须显式调用，对活跃成员、脏工作/未合并工作或所有权漂移会拒绝（仅文档规定的 `force` 可豁免脏/未合并检查）；恢复流程绝不会强行丢弃工作。目前只在 Windows + Node 24 + Git 2.54 上实际验证。详见[运行时运维契约](./docs/runtime-operations-contract.md)与[工作树契约](./docs/worktree-isolation-contract.md)。
- **标准与加固安全模式。** `security.mode` 默认为 `standard`：保留原有工具策略行为，审计为最佳努力，不请求审批或沙箱。角色预设与模板仍只是工具名称过滤，不是隔离。`hardened` 模式必须成功注册宿主工具前后置钩子，否则拒绝启动。协调类与只读工具无需审批即运行；shell、文件写入、网络与未知工具每次调用都需要**宿主审批服务**重新允许，审批服务不可用则失败关闭（拒绝），并遵循宿主的拒绝/取消决定。组合代码执行工具（`run_code`/`execute_tool`）在审批前就被一律拒绝。若宿主挂载了沙箱服务，插件会为成员会话请求配置的模式（`read-only`、默认 `workspace-write` 或 `danger-full-access`）；界面如实显示宿主报告的可用/不可用/错误与 partial/full，不据此宣称已隔离。审批与工具元数据写入有界、脱敏为最佳努力的 JSONL 审计日志；加固模式下若作出风险决定前的审计写入不可用，风险工具会被拒绝。详见[安全契约](./docs/security-contract.md)。
- **持久恢复元数据与写回围栏。** `team.json` 仍是权威状态。带校验和的派生边车 `recovery-checkpoint.json` 只保存精简投影：任务/成员前沿、邮箱账本与事件游标，绝不含提示词、输出、发现、证据、产物、凭据或围栏令牌。现有的显式恢复会核对边车，并把每个符合条件的开放成员 attempt 仅重新武装一次，保留 attempt id，同时换发新的运行时 epoch 与围栏令牌；恢复后的成员写回必须携带该令牌，缺失、伪造或已过期的令牌会被拒绝。已完成/已取消任务不受影响；没有自动恢复，也没有新的 HTTP 检查点接口。这是带至少一次恢复钩子的崩溃可恢复元数据，不是分布式事务或恰好一次执行；两个文件之间发生崩溃可能让边车保持陈旧，直到下一次写入或显式恢复，边车也从不用于重建团队状态。完全相同的重复汇报可以去重，但同一组 ids 下改动过的内容会被当作新消息。详见[恢复契约](./docs/recovery-contract.md)。

## 常用配置

默认开箱即用，如需覆盖可在 profile 的 `cordis.patch.yml` 中配置 `agent-teams`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `stateDir` | `.agent-teams` | 团队状态目录名（位于工作区下） |
| `memberProvider` | `spawn` | 子 Agent 运行后端（`spawn` / `fork`），**不是** LLM provider |
| `memberModel` / `memberLlmProvider` | 沿用队长路由 | 可选：覆盖成员默认模型及其 LLM provider |
| `memberMaxDepth` | `0` | 成员相对委派层数上限；设为 `>= 1` 时还须调高宿主 `subagent.maxDepth >= 2` |
| `maxMembers` | `8` | 单个团队的成员人数上限 |
| `maxConcurrentTasks` | `8` | 每个团队同时处于 `claimed`/`in_progress` 的任务上限；超出部分保持 `pending`，`0` = 不限制 |
| `maxTaskRetries` | `2` | 成员终态瞬时失败后自动重试同一任务的次数上限；`0` = 关闭 |
| `retryBaseDelayMs` / `retryMaxDelayMs` | `1000` / `30000` | 自动重试的指数退避起始值与单次等待上限（毫秒） |
| `slashCommand` | `true` | 设为 `false` 可关闭 `/agent-teams` 入口，仅保留自然语言触发 |
| `templateStorePath` | `$DSH_HOME/agent-teams/templates.json` | 可选：跨工作区共享的自定义模板库文件，位于工作区之外 |
| `security` | `standard`，成员沙箱模式 `workspace-write` | 可选 `{ mode: 'standard' \| 'hardened', memberSandbox: 'read-only' \| 'workspace-write' \| 'danger-full-access' }`；沙箱模式只是向宿主提出的请求，不是插件自行强制执行的边界 |
| `budgets` | 未设置（不限额） | 可选 `teamDefaults`、按 `members` 覆盖与显式 `modelRates`，用于 token/成本/时间/停滞治理；`warningRatio` 默认 `0.8` |
| `worktrees` | `{ enabled: false }` | 可选：为选中的 `members` 提供 Git 工作树隔离；只是目录与分支隔离，绝不是 OS 沙箱 |
| `operations` | 每 `2000` ms 轮询 | 可选的运维覆盖项：`stateDir`、`budgets`、`worktrees`、`pollIntervalMs`（最小 50 ms） |

成员终态瞬时失败会在同一任务、同一成员上按持久化的有界退避自动重试；永久错误或自动重试预算耗尽仍保持 `failed`，等待队长显式转派。`team.json` 是权威检查点：重启保留已完成的任务与成员记录、已消耗的重试预算及待执行的退避截止时间；恢复后的团队仍以暂停状态开始，需要显式恢复/准入。在 v0.3 中，恢复边车与恢复写回围栏围绕该流程增加元数据核对与写回保护；它们不替代 `team.json`，也不让工具副作用变成恰好一次。可重试错误、并发上限与重启语义详见 [docs/usage.md](./docs/usage.md) 及[恢复契约](./docs/recovery-contract.md)。

内置角色工具预设无需配置：`role` 精确为 `reviewer` 时只读（`read`/`glob`/`grep`）；`tester` 可读取并运行原生 shell 测试，但不含文件写入工具；`coder` 可读取/修改文件（`write`/`edit`/`apply_patch`），不含 shell。显式 `tool_policy` 优先于角色；`toolPolicies` 中同名 id 会覆盖内置预设。未知角色保持原有工具集。以上预设只过滤模型可见、可调用的工具，**不是 OS 沙箱**、文件系统 ACL 或命令白名单：`tester` 的原生 shell 仍可执行任意代码，并以宿主进程权限间接写入文件或访问网络；`coder` 的文件访问仅受宿主工具自身限制。详见 [docs/usage.md](./docs/usage.md) 的“内置角色工具预设”一节。

自定义 `toolPolicies`、`fallback`、`executionPrompt`、命名多角色 `profiles` 与质量门禁见 [docs/usage.md](./docs/usage.md)。

## 已知限制

- 一个队长同一时间只能带一个活动团队。
- 状态基于本地文件并在单 DSH 进程内串行操作，不协调多进程同时修改同一团队。
- 面板如实展示磁盘持久化状态；若模型完成工作但漏调状态更新，队长会以 `agent_teams_status` 为准汇总。
- **v0.3 在已验证宿主上仍属实验性。** 工作树隔离与运维运行时只在 Windows + Node 24 + Git 2.54 上实际验证；POSIX 路径/大小写行为、不含 `merge-tree --write-tree` 的旧 Git、其他文件系统与长时间运行的真实模型会话均未探测。工作树不是沙箱；宿主沙箱仅限文件系统（不隔离网络、进程、系统调用或凭据），`danger-full-access` 不请求任何文件系统限制。
- **安全证据止步于宿主接缝。** 真实宿主探针挂载了解包的 DSH `0.4.1-alpha.1` 工具服务，并在真实审批接缝处使用进程内的审批/沙箱服务桩；没有走通已安装桌面的审批对话框、“永不询问”持久化选择或真实 OS 隔离器。缺少所需工具钩子的宿主无法强制执行加固模式，旧宿主继续走标准/回退行为。详见 [v0.3 验证证据](./docs/v0.3-verification-evidence.md)。
- **部分安全能力是最佳努力，不是保证。** 按成员幂等回执每队只保留最新 100 条，足够晚的重放可能在回执被淘汰后再次执行；损坏的回执返回错误。加固审计在审批服务抛错或返回非预期结果时可能缺少终态审批结果记录（探针中执行仍被阻止）；基于模式的脱敏是尽力而为，审计历史有界且会丢失。模板快照脱敏与审计元数据不是密钥保管库或取证日志；恢复元数据不是签名或访问控制。
- **恢复不是恰好一次。** 围栏令牌保护的是插件显式恢复路径之后的成员写回；一个人为构造、同一成员有两个 `in_progress` 任务的畸形状态只会为第一个任务加围栏，正常调度器不会产生该状态。`team.json` 与边车之间崩溃可能让边车保持陈旧直到核对；从不依据边车重建团队，也无法撤销外部工具副作用。
- **UI 证据包含一次真实宿主走查及独立夹具。** 签入的 v0.3 浏览器报告是在系统 Chrome 中以构建后的客户端模块对模拟宿主/后端运行。另由独立验证把修复后的 rc.2 归档安装到隔离的真实 DSH `0.4.1-alpha.1` profile，并在已认证的系统 Chrome 中操作随包模板界面：创建/编辑/复制/删除及刷新后的持久化、**使用草案**、保存快照、审批/守卫响应与 390px 布局均正常。这是 Chrome 对接已安装宿主与实际随包 bundle，不是 Electron 窗口的像素检查，GUI 走查止于暂存草案，没有真实模型回合。AI 模板的保存/列出/读取/创建在真实 harness 工具上运行，只有 LLM 适配器是模拟的。配置后的预算停滞、受守卫 Git 集成与加固审批对话框流程没有在该宿主上以交互方式重跑。真实宿主安全探针独立于夹具与这次 GUI 走查。之后的补丁未重新进行已安装宿主 GUI 走查：v0.3.1 补丁规范化控制、恢复与调度路径上的工作区身份；v0.3.2 进一步在 Node 进程内按仓库串行化 Git 工作树管理，以关闭 Windows 上偶发的并发竞态。rc.2 与较早的夹具/接缝运行仍是支撑性基线证据，不是对修正后 v0.3.2 运行时的已安装宿主认证。

## 文档与开发

| 指南 | 内容 |
| --- | --- |
| [使用指南](./docs/usage.md) | 架构、23 个工具、状态机、模板库、按成员控制、预算/工作树/安全、恢复、角色预设、可靠性、`toolPolicies`、多角色 `profiles`、Web UI 与质量门禁 |
| [v0.3 验证证据](./docs/v0.3-verification-evidence.md) | 本地与独立门禁、真实宿主 GUI 与 AI 模板流程、安全探针、浏览器夹具、打包校验和与已知 v0.3 限制 |
| [维护与发布](./docs/maintenance-workflow.md) | Fork CI、产物、兼容策略与旧宿主处理 |
| [验证指南](./docs/verification-guide.md) | 离线、组合、真实 e2e 与 GUI 验证 |
| [插件开发与 Skill](./docs/developing-dsh-plugins.md) | DSH 插件开发指南；上游 Skill 可通过 `npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` 安装 |

```sh
pnpm install && pnpm build && pnpm verify
```

`pnpm verify` 已包含 `pnpm verify:v03`，会运行十二个随包提供的 v0.3 套件（安全、恢复、模板、成员控制及其集成、资源治理器、工作树、运行时运维，以及三个界面渲染套件）；`pnpm verify:coverage` 也会自动发现它们。`docs/*-verification/` 下的浏览器截图报告是单独的夹具证据，`pnpm verify` 不会重新生成；最终真实宿主 GUI 走查同样是独立检查，不属于门禁步骤。

## 许可证

本项目采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](./LICENSE)，不向 Anthropic 及第 2 条列明的其他主体授予任何权利。独立开发者为自身且与 Anthropic 无关的目的使用本项目时，可以自行选择工具。

截至提交 `1a75e07` 已按 MIT 发布的内容继续适用[原 MIT 许可声明](./LICENSE-MIT)。第三方材料保留各自的许可证。