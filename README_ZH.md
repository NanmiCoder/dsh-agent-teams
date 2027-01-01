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

## Fork 构建：DSH `0.4.1-alpha.1` 与 AgentTeams v0.5.0 预发布版

这是 `trung1560x2/dsh-agent-teams` 的 fork。当前源码为面向 DSH `0.4.1-alpha.1`（预览版）的 AgentTeams **0.5.0，已在用户 fork 上发布为经过验证的 GitHub 预发布版**。不可变的 [v0.5.0 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.5.0) 附带由已验证提交 `4e21067` 构建的原始 `nanmicoder-dsh-agent-teams-0.5.0.tgz` 与 `.sha256`，注解标签 `v0.5.0` 指向该提交。**这不是 npm 发布，也不是上游发布，发布工程没有将其安装到常规 Desktop 配置中**；npm 包与插件页“刷新”仍指向上游包。较早发布的 [v0.4.2 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.4.2) 是已被取代的基线；v0.4.0 与 v0.4.1 从未发布，不得安装。本版本保留已恢复的全局 **Teams** 侧边栏入口、**AgentTeams** 输入框按钮、预览宿主兼容与可选的 v0.4 运维功能。v0.5.0 新增：经批准的团队生命周期与保留控制、全局搜索和向后兼容的团队升级；紧凑的越南语优先仪表板，可选语言与浅色/深色主题；直接人工监督，包括暂停/继续/停止、成员消息、依赖视图与干预；共享工作区、交付物、重放及建议性的运行报告/评分卡；带脱敏与冲突安全导入导出的版本化模板工作室；真正的无界面 CLI 与持久自动化队列和计划；区分估算与适配器所报实际值的用量报告、预测和预检；宿主密钥加固、紧急控制与证据核验；SQLite WAL、完整性锚点、OS 锁与受监督的后台恢复；以及需审批的本地 Git 与 GitHub 流程和隔离的冲突处理。实际值与建议性检查不会静默执行硬上限。状态与边界见 [FORK_NOTES.md](./FORK_NOTES.md)，变化与真实限制见 [v0.5.0 发布说明](./release-notes/v0.5.0.md)（越南语；不可变的打包时快照，其中“未发布”状态早于正式发布），打包与发布记录见 [t21 打包证据](./docs/v0.5.0-release-evidence.md) 与 [t23 发布证据](./docs/v0.5.0-publication-evidence.md)。

<a id="v041-可靠性更新"></a><a id="v042-可靠性更新"></a>

**保留的 v0.4 基线（已发布的 v0.4.2 补丁级别）。** v0.5.0 候选保留可选的 v0.4 功能集及随较早的已发布 v0.4.2 构建交付的两项 Windows 可靠性修复。[v0.4.1 状态写一致性修复](#v041-可靠性更新) 与 [v0.4.2 有界锁竞争加固](#v042-可靠性更新) 属于未变的基线行为，不是新增的 v0.5.0 声明：退化写入围栏仍有界，遇到真正损坏或停滞写入仍失败关闭；瞬时锁竞争重试仍是有界、核对所有权的建议性文件系统锁，只面向本机合作进程。其原始行为、证据与限制见 [v0.4.2 发布说明](./release-notes/v0.4.2.md) 与 [v0.4.2 验证证据](./docs/v0.4.2-verification-evidence.md)。

## 一句话，拉起一支协作团队

`dsh-agent-teams` 把当前 DeepSeek Harness 会话变成队长：自动拆解任务与依赖、分工给专业子 Agent，协作完成后汇总交付。

相比 DSH 自带子 Agent，它多了 3 件事：

- **先审后跑**：默认先生成成员阵容和任务依赖图，点 **确认并启动团队** 后才创建子会话并派工。
- **依赖自动调度与成员直连**：前置任务完成后自动解锁下一步，成员可直接互发消息，不用事事绕队长。
- **异构模型与原生实时面板**：按角色分配不同模型，在原生「团队协作」标签页看进度、依赖图与历史归档。

## 安装此 fork 构建

**v0.5.0 已在用户 fork 上发布为 GitHub 预发布版。** 从 [v0.5.0 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.5.0) 下载 `nanmicoder-dsh-agent-teams-0.5.0.tgz` 与匹配的 `.sha256`；归档为 **7,732,843 字节**，SHA-256 为 `6269dceb10374dd91fcf9311c28d046d6b277bb65b0172357f153ecf23f48294`。它没有发布到 npm，上游 npm 精确版本或插件页“刷新”不会安装它。发布工程没有将该归档安装到常规 Desktop 配置；在那里安装是需要用户另行授权的步骤。[v0.4.2 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.4.2) 是已被本版本取代的较早发布基线。v0.4.0 与 v0.4.1 从未发布，其归档与提交不得安装。fork 目标宿主为 DSH `0.4.1-alpha.1`（预览版）；证据与边界见 [FORK_NOTES.md](./FORK_NOTES.md)、[v0.5.0 发布说明](./release-notes/v0.5.0.md)、[t23 发布证据](./docs/v0.5.0-publication-evidence.md) 与已发布的 [v0.4.2 验证证据](./docs/v0.4.2-verification-evidence.md)。

### 从源码或本地候选包构建

1. 在已发布标签或候选修订的 fork 检出运行下列命令后再打包。不要依赖 `pnpm pack` 执行项目 `prepublishOnly` 脚本（`pnpm build && pnpm verify`）：这些候选在 Windows 上打包时该钩子并未被调用。已发布的 v0.5.0 通过显式执行 `pnpm build`、`pnpm typecheck`、完整 `pnpm verify` 链及元数据门禁，再打包并独立验证。最终树的本地门禁退出码均为 0：**992 个测试，988 通过，4 个受平台条件限制的 POSIX 探针跳过，0 失败，0 取消**，包含确定性的 loopback `verify:runtime-e2e`。独立 t22 复核了归档，并以确定性 loopback 模型在真实打包 Desktop 上通过 **43/43**；这不是在线模型供应商证据。**托管 CI 不是绿色：** GitHub 为已验证提交创建了零个工作流运行/检查，唯一一次手动派发返回 HTTP 422 `Actions has been disabled for this repository`。准确命令、摘要、证据边界与限制见 [t21 打包证据](./docs/v0.5.0-release-evidence.md) 与 [t23 发布证据](./docs/v0.5.0-publication-evidence.md)。

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm typecheck
   pnpm verify
   pnpm pack
   ```

2. 按 `.sha256` 核对归档。已发布的 v0.5.0 资产为 `nanmicoder-dsh-agent-teams-0.5.0.tgz` 与 `nanmicoder-dsh-agent-teams-0.5.0.tgz.sha256`；103 字节 ASCII 附属文件的自身 SHA-256 为 `3c18ebad269339a45d0c13e641ffb7f7d5625241cc617504dd1b7af5864f25f7`。独立下载回读与已发布归档和附属文件逐字节匹配；摘要、目录审计与验证边界记录在归档之外的 [t23 发布证据](./docs/v0.5.0-publication-evidence.md)。归档不可能包含自身摘要。
3. 在你明确决定安装经校验的发布版 `.tgz` 后，在 DSH Desktop 打开 **插件**，如已有旧 `dsh-agent-teams` 条目先移除，再点击 **添加插件** 选择 `.tgz`。不要对 `desktop` profile 使用解压后的 CLI。入口未显示时刷新或重启；既有团队留在工作区 `.agent-teams`。发布工程本身没有在常规配置中执行此安装。

### 从 fork 的 Git 源安装

fork 源码地址为 `https://github.com/trung1560x2/dsh-agent-teams`。若 DSH 支持在 **插件 → 添加插件** 中填写 Git 源，宿主的 Git 支持与 ref 选择决定实际提交；默认分支可能领先于上次正式发布。Git 安装不是经校验的归档，也不支持原生在线更新按钮。需要可复现安装时，请优先使用已发布 Release 附带且经校验的 `.tgz`。

### 上游 npm 包（不是此 fork）

上游 NanmiCoder 项目独立发布[上游 npm 包](https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams)。安装它得到上游代码，不包含此 fork 改动。上游宿主要求与安装命令见 [上游 README](https://github.com/NanmiCoder/dsh-agent-teams#readme) 及 Releases。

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

## 使用 v0.4 功能（发布候选）

所有 v0.4 功能为可选或增量能力，v0.2/v0.3 默认行为保持不变；在本机仍属实验性。精确字段、上限与错误以契约文档为准，[v0.4 验证证据](./docs/v0.4-verification-evidence.md)区分合成/桩宿主检查与真实安装包 Desktop 运行。

- **Trace、用量账本与可观测性视图。** 配置 `observability.traces` / `observability.budgets` 才启用持久元数据 trace 与已提交用量记账；没有 `observability` 块时关闭，旧行为不变。认证 owner 路由 `GET /plugins/dsh-agent-teams/observability`（`view=overview|status|traces|budget`、过滤、游标）与 `/observability/export` 提供脱敏元数据与规范导出。Trace 不记录提示词、消息、输出、工具参数或请求头，也未加密。账本区分字符估算与主机会话报告的已提交实际用量；金额只是显式费率估算，绝不是账单。治理是消费后轮询评估，不是请求前硬拦截。回放只消费导出事件、离线进行，摘要证明包完整性而非签名者真实性。见 [trace 契约](./docs/trace-contract.md)、[用量预算契约](./docs/usage-budget-contract.md)与[可观测性契约](./docs/observability-contract.md)。
- **沙箱边界、审计校验、审批预览、网络策略与密钥引用。** 加固模式可请求宿主 OS 隔离器；适配器失败关闭，绝不静默退回非隔离执行。本机真实 Windows 适配器报告 `windows-acl`，最多提供部分文件写入/删除隔离；宿主缺少 `koffi`，实际受限执行未验证。进程内钩子不隔离网络、进程或凭据。`GET /plugins/dsh-agent-teams/security` 新增 `hardening`、`network`、`secrets`；`GET .../security/audit/verify` 校验哈希链（仅 `empty`/`legacy`/`intact` 时 `ok:true`；发现篡改仍 HTTP 200 但 `ok:false`）。这是可发现篡改，不是 WORM：同时一致重写全部链段与本地锚点不可发现。审批预览会脱敏且仅作建议，绝不自动批准。网络策略对宿主内联网络分类调用的 URL 提取是启发式，不是防火墙。密钥引用/租约 API 仅存元数据，绝不保存明文值，也没有 HTTP 路由。见[安全契约](./docs/security-contract.md)。
- **控制中心、回退策略与团队洞察。** owner 专用 `/plugins/dsh-agent-teams/control-center` 路由与 captain 专属 `agent_teams_control_center` 工具提供 DAG 快照、有界线程、仅在暂停/部分状态可提交并在显式恢复时应用的指令修订，以及按需派生通知（无后台推送/轮询）。`/control-center/fallback` 允许所有者读取并以 CAS 修改每成员最多八条 `{provider, model}` 的有序 `fallbackChain`，每条由宿主校验；在线编辑只影响后续回合。有序多跳切换已在进程内用原生模型失败路径与每回合锁存边界验证；真实供应商故障转移与计费未执行。`/plugins/dsh-agent-teams/insights` 从快照、trace 与经验证用量报告生成只读建议；只有显式 `snapshot` 动作才写入最新带校验报告。建议始终需要人工复核，绝不自动施加；费用是显式费率估算而非账单，模板/角色/模型队列相互重叠不可相加。见[控制中心契约](./docs/control-center-contract.md)与[洞察契约](./docs/insights-contract.md)。
- **运维中心：Git 队列、证明/审批、审计与回滚。** 启用 `worktrees.enabled` 后，`GET|POST /plugins/dsh-agent-teams/integration-queue` 可入队成员工作树候选，在一次性候选中运行配置检查生成证明，并仅在显式审批绑定证明和快进检查通过后集成到当前检出主分支。绝不自动批准；本地 PR 草稿 `networkCreated:false`，不推送、不创建远程 PR。`GET|POST /plugins/dsh-agent-teams/recovery` 每次只读一个范围（主工作区或精确且已绑定就绪的 `worktreeId`）；`POST` 的 `action:"rollback"` 必须提供字面量 `true` 或 `"ROLLBACK_FILE_EFFECTS"` 确认、1–64 个回执 id 与可选 `force`。只为受管 `write`/`edit`/`apply_patch` 的常规文件记录预映像。回滚必须显式触发、绝不自动，只恢复文件字节；不能撤销 shell/网络/MCP/未知工具或非文件副作用，不改写 Git 或任务；个别回执独立处理，拒绝时可能已有部分恢复。运维中心也展示只读 `/insights`。见[集成工作流契约](./docs/integration-workflow-contract.md)、[恢复集成契约](./docs/recovery-integration-contract.md)、[副作用日志契约](./docs/recovery-side-effects-contract.md)与[运行时路由契约](./docs/v04-runtime-integration-routes-contract.md)。
- **诚实证据边界。** v0.4.0 最终归档的独立复核 t32 通过了本地门禁，并把该归档离线安装到全新隔离 profile 的真实打包 Desktop（运行时 `0.4.1-alpha.1`）运行：**47/47 断言**，使用确定性回环模型桩（`realProviderUsed:false`）。实际观察到控制中心、默认关闭 trace/预算的可观测性、队列禁用的运维中心、完整审计、`rolled_back` 恢复回执、回退就绪视图（尚未配置路由）、保存后的模板快照，以及 **Use draft** 把 159 字符草案替换为预期 13 段、779 字符的受管草案且未发送。未调用付费或实时供应商，也未观察到实际账单；该 Desktop 走查没有执行默认关闭的 trace/预算/队列/回退保存与实时切换、GUI 回滚确认、绑定工作树回滚或 OS ACL 受限执行。较早 t25 的 43/43 安装包清单仍报告较早的已发布版本，覆盖真实团队流程、主工作区受管 write/edit 回滚与认证路由读取。修复后的真实 Electron/Lexical 探针 t29（11/11）与打包 Desktop 回归 t30（22/22）使用一次性 profile 中修复后的编译构建，不是最终归档。这些是 v0.4.0 基线或修复证据，**不是对 v0.4.2 归档的独立验证**。新的锁竞争套件向各存储注入真实 Node 文件系统故障，是确定性本地证据，不是对任意实际 Windows ACL 或杀毒软件时序的证明，也不能替代托管或独立证据。v0.4.2 归档的独立复验与托管结果只在观察后记录。其余 API/运行时证据来自合成或 headless mock-host，不是实时 Desktop。锁只协调本机合作进程，不约束任意工具或分布式文件系统。审计可发现篡改但非 WORM；日志预映像未加密；密钥租约仅元数据。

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
| `security` | `standard`，成员沙箱模式 `workspace-write` | 可选 `mode`（`standard` \| `hardened`）、`memberSandbox`（`read-only` \| `workspace-write` \| `danger-full-access`），以及 v0.4 加固/网络/密钥设置和 `requireHostSandbox`（仅 hardened 的 `confined` \| `full`）；沙箱模式是向宿主的请求，不是插件强制边界 |
| `budgets` | 未设置（不限额） | 可选 `teamDefaults`、按 `members` 覆盖与显式 `modelRates`，用于 token/成本/时间/停滞治理；`warningRatio` 默认 `0.8` |
| `worktrees` | `{ enabled: false }` | 可选：为选中的 `members` 提供 Git 工作树隔离；只是目录与分支隔离，绝不是 OS 沙箱 |
| `operations` | 每 `2000` ms 轮询 | 可选的运维覆盖项：`stateDir`、`budgets`、`worktrees`、`pollIntervalMs`（最小 50 ms） |
| `observability` | 未设置（关闭） | 可选 v0.4 `traces`、`budgets` 持久元数据/用量设置、`projectId`、`pollIntervalMs`、`estimateCharsPerToken`；见可观测性与用量预算契约 |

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
| [使用指南](./docs/usage.md) | 架构、24 个工具、状态机、模板库、按成员控制、预算/工作树/安全、恢复、角色预设、可靠性、`toolPolicies`、多角色 `profiles`、Web UI、质量门禁与 v0.4 运维/控制中心 |
| [t23 发布证据](./docs/v0.5.0-publication-evidence.md) / [t21 打包证据](./docs/v0.5.0-release-evidence.md) | 已发布 fork 预发布版：注解标签/提交、归档与附属文件摘要、独立下载回读、PR 更新、托管 CI 限制，以及打包和 t22 验证记录 |
| [已发布的 v0.4.2 基线说明](./release-notes/v0.4.2.md) / [证据](./docs/v0.4.2-verification-evidence.md) | 较早发布的 fork 构建，作为候选已被取代：两项 Windows 可靠性修复、保留的 v0.4 功能及其原始门禁与限制 |
| [v0.5.0 发布说明](./release-notes/v0.5.0.md) | 越南语打包时说明：面向用户的变化、打包前验证、真实限制及发布前快照状态；正式发布状态与 t22 结果以在线 Release 为准 |
| [历史 v0.4.1 说明](./release-notes/v0.4.1.md) / [证据](./docs/v0.4.1-verification-evidence.md) | 被拒的本地候选：状态写修复保留到 v0.4.2；托管 main 全绿而 fix Windows 因锁竞争失败；从未发布 |
| [历史 v0.4.0 说明](./release-notes/v0.4.0.md) | 已被取代的候选：功能基线、模板草案修复证据与较早的本地门禁；从未正式发布 |
| [v0.3 验证证据](./docs/v0.3-verification-evidence.md) | 本地与独立门禁、真实宿主 GUI 与 AI 模板流程、安全探针、浏览器夹具、打包校验和与历史已知 v0.3 限制 |
| [维护与发布](./docs/maintenance-workflow.md) | Fork CI、产物、兼容策略与旧宿主处理 |
| [验证指南](./docs/verification-guide.md) | 离线、组合、真实 e2e 与 GUI 验证 |
| [插件开发与 Skill](./docs/developing-dsh-plugins.md) | DSH 插件开发指南；上游 Skill 可通过 `npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` 安装 |

```sh
pnpm install && pnpm build && pnpm verify
```

`pnpm verify` 同时包含 `pnpm verify:v03`（十二个随包 v0.3 套件）与 `pnpm verify:v04`（显式列出的 20 个 v0.4 套件、273 个测试：控制中心运行时/界面、回退策略 API/界面、审计/运维/洞察路由、Git 集成队列、运行时可观测性、可观测性/运维中心界面、恢复集成、安全加固、副作用日志、团队洞察、trace 存储、用量账本、锁竞争故障注入、退化写入时的状态一致性、Desktop 草案回归测试及 Desktop 夹具/实时守卫）。v0.4.2 候选的完整运行以 0 退出，实测约 268.2 秒：**992 个测试中 988 通过、0 失败、0 取消，4 个既有的受平台条件限制 POSIX 权限探针跳过**。显式 `pnpm verify:v04` 门禁以 **273/273** 通过，耗时约 54.3 秒。[历史 v0.4.1 证据](./docs/v0.4.1-verification-evidence.md)与[历史 v0.4.0 验证证据](./docs/v0.4-verification-evidence.md)保留较早门禁及其安装包证据。模板草案探针与打包 Desktop 草案回归是独立的 Electron 运行，不由该门禁重新生成。随后执行 `pnpm verify:git-artifact`；`pnpm verify:release` 与 `pnpm verify:readme` 单独校验元数据。`pnpm verify:coverage` 也会自动发现随包测试。`docs/*-verification/` 下的报告是独立的 headless Chromium mock-host 证据，`pnpm verify` 不会重新生成；打包 Desktop 运行同样独立于该门禁。

## 许可证

本项目采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](./LICENSE)，不向 Anthropic 及第 2 条列明的其他主体授予任何权利。独立开发者为自身且与 Anthropic 无关的目的使用本项目时，可以自行选择工具。

截至提交 `1a75e07` 已按 MIT 发布的内容继续适用[原 MIT 许可声明](./LICENSE-MIT)。第三方材料保留各自的许可证。
