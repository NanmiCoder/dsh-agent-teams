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

## Fork 构建：DSH 0.4.1 与恢复的入口

这是 `trung1560x2/dsh-agent-teams` 的 fork。其尚未发布的构建（当前为 **0.2.0**）恢复了全局 **Teams** 侧边栏入口和 **AgentTeams** 输入框按钮，并在上游 PR #414 的 0.4 工作区根目录修复之上增加了 DSH `0.4.1-alpha.1` 兼容支持。v2 更新还提供仅填入草稿的可编辑团队模板、成员级控制台观测与整队暂停/恢复/停止控制、按角色的工具预设，以及有界重试、并发上限和检查点恢复。**0.2.0 未发布到 npm**；npm 包和插件页的“刷新”按钮指向上游发布，不是此 fork 构建。fork 变更、验证证据与限制见 [FORK_NOTES.md](./FORK_NOTES.md)，用法与升级细节见 [v0.2.0 发布说明](./release-notes/v0.2.0.md)。本 fork 的 **Fork CI** 仅配置用于构建、验证并上传产物，从不发布到 npm 或创建 Release。GitHub Actions 托管运行的结果不属于这个包的验证证据；可复现的交付物是[本地安装方式](#install-this-fork-build)中所述的经本地验证的包。

## 一句话，拉起一支协作团队

`dsh-agent-teams` 把当前 DeepSeek Harness 会话变成队长：自动拆解任务与依赖、分工给专业子 Agent，协作完成后汇总交付。

相比 DSH 自带子 Agent，它多了 3 件事：

- **先审后跑**：默认先生成成员阵容和任务依赖图，点 **确认并启动团队** 后才创建子会话并派工。
- **依赖自动调度与成员直连**：前置任务一完成自动解锁下一步，成员之间可直接互发消息，不用事事绕队长中转。
- **异构模型与原生实时面板**：按角色分配不同模型，在原生「团队协作」标签页实时看进度、依赖图与历史归档。

## 安装此 fork 构建

此 fork 构建通过 `.tgz` 包或 fork 的 Git 源分发，**不通过 npm 发布**。本地包版本 **0.2.0** 尚未发布；请不要使用 npm 精确版本或插件页的“刷新”按钮安装此 fork。此 fork 的本地验证目标为 DSH `0.4.1-alpha.1`（预览版）；验证证据与限制见 [FORK_NOTES.md](./FORK_NOTES.md)。

### 使用 Fork CI 产物或本地构建包

1. 待维护者推送此工作流且某次 **Fork CI** 成功后，打开 [fork Actions 页面](https://github.com/trung1560x2/dsh-agent-teams/actions)，从该次运行下载 `dsh-agent-teams-fork-<commit-sha>` artifact zip，并解压出 `dsh-agent-teams-fork.tgz` 及其 `.sha256` 文件（artifact 保留 14 天）。v0.2.0 交接包已在本地验证，不依赖托管运行。也可从 fork 源码目录在本地构建：

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm pack
   ```

2. 按 [产物校验与安装说明](./FORK_NOTES.md#ci-and-release-artifacts) 校验下载的 CI 产物，或记下本地生成的 `.tgz` 路径。
3. 在 DSH Desktop 打开 **插件**，如已安装旧的上游 `dsh-agent-teams` 条目请先移除，再点击 **添加插件** 选择 `.tgz`。不要对 `desktop` profile 使用解压后的 CLI。若入口未显示，请刷新页面或重启应用；既有团队保留在工作区 `.agent-teams` 状态中。

### 从 fork 的 Git 源安装

如果你的 DSH 版本支持在 **插件 → 添加插件** 中填写 Git 源，可在目标提交推送到 fork 远端后填写 `https://github.com/trung1560x2/dsh-agent-teams`。Git 源支持取决于宿主版本；Git 安装跟随 fork 分支，不固定到验证过的归档或某个发布版本，也不支持 DSH 原生在线更新按钮。如需可复现的 fork 构建，请优先使用已校验的 `.tgz`。

### 上游 npm 包（不是此 fork）

上游 NanmiCoder 项目独立在 npm 发布自己的[上游 npm 包](https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams)。安装上游包得到的是上游代码，不包含此 fork 的 v2 改动。上游的宿主版本要求与安装命令见 [上游 README](https://github.com/NanmiCoder/dsh-agent-teams#readme) 及 Releases。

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

## v2 功能怎么用

- **从模板起草团队。** 在输入框工具栏点击 **模板**，或在 **团队控制台** 顶部及就绪空状态点击 **用模板起草**。可选 **调研与分析**（3 个智能体）、**功能开发 + 评审**（4 个）、**测试与质量保障**（4 个）；可修改团队目标、角色和任务，并增删角色（1–8 个）。**插入到输入框** 会替换当前草稿，填入可编辑的 `/agent-teams ` 请求。它不会自动发送或创建任何内容：请先检查、手动发送，再审批队长给出的待确认计划。详见 [使用指南](./docs/usage.md)。
- **观察成员。** 控制台成员列表和成员检查器展示主机回报的实时状态（工作中、自动重试中、待命、已暂停、已停止等）、主机报告时的生效模型路由与思考强度、已记录的 LLM 与工具耗时（并非墙钟在线时长），以及脱敏后的最近错误。
- **控制整队。** 成员检查器中的 **团队控制** 作用于整个团队：**暂停团队**、**恢复运行**（部分恢复失败后显示为 **重试恢复**）以及 **停止团队…**，恢复按钮会标出可恢复的成员数。不可用操作会保持禁用并说明原因。停止需要再次确认，确认框会说明受影响的任务与成员数量；已完成的结果会保留。主机暂未提供按成员取消或重试的接口。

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

成员终态瞬时失败会在同一任务、同一成员上按持久化的有界退避自动重试；永久错误或预算耗尽仍保持 `failed`，等待队长显式转派。`team.json` 即恢复检查点：重启保留已完成的任务与成员记录、已消耗的重试预算及待执行的退避截止时间；恢复后的团队仍以暂停状态开始，需要显式恢复/准入。可重试错误、并发上限与重启语义详见 [docs/usage.md](./docs/usage.md) 的“瞬时失败重试、并发上限与恢复检查点”一节。

内置角色工具预设无需配置：`role` 精确为 `reviewer` 时只读（`read`/`glob`/`grep`）；`tester` 可读取并运行原生 shell 测试，但不含文件写入工具；`coder` 可读取/修改文件（`write`/`edit`/`apply_patch`），不含 shell。显式 `tool_policy` 优先于角色；`toolPolicies` 中同名 id 会覆盖内置预设。未知角色保持原有工具集。以上预设只过滤模型可见、可调用的工具，**不是 OS 沙箱**、文件系统 ACL 或命令白名单：`tester` 的原生 shell 仍可执行任意代码，并以宿主进程权限间接写入文件或访问网络；`coder` 的文件访问仅受宿主工具自身限制。详见 [docs/usage.md](./docs/usage.md) 的“内置角色工具预设”一节。

自定义 `toolPolicies`、`fallback`、`executionPrompt`、命名多角色 `profiles` 与质量门禁见 [docs/usage.md](./docs/usage.md)。

## 已知限制

- 一个队长同一时间只能带一个活动团队。
- 状态基于本地文件并在单 DSH 进程内串行操作，不协调多进程同时修改同一团队。
- 面板如实展示磁盘持久化状态；若模型完成工作但漏调状态更新，队长会以 `agent_teams_status` 为准汇总。

## 文档与开发

| 指南 | 内容 |
| --- | --- |
| [使用指南](./docs/usage.md) | 架构、14 个工具、状态机、模板、角色预设、可靠性、`toolPolicies`、多角色 `profiles`、Web UI 与质量门禁 |
| [维护与发布](./docs/maintenance-workflow.md) | Fork CI、产物、兼容策略与旧宿主处理 |
| [验证指南](./docs/verification-guide.md) | 离线、组合、真实 e2e 与 GUI 验证 |
| [插件开发与 Skill](./docs/developing-dsh-plugins.md) | DSH 插件开发指南；上游 Skill 可通过 `npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` 安装 |

```sh
pnpm install && pnpm build && pnpm verify
```

## 许可证

本项目采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](./LICENSE)，不向 Anthropic 及第 2 条列明的其他主体授予任何权利。独立开发者为自身且与 Anthropic 无关的目的使用本项目时，可以自行选择工具。

截至提交 `1a75e07` 已按 MIT 发布的内容继续适用[原 MIT 许可声明](./LICENSE-MIT)。第三方材料保留各自的许可证。
