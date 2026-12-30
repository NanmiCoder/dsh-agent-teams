<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="dsh-agent-teams 把一个 DeepSeek Harness 会话变成可协作的多智能体团队">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams"><img src="https://img.shields.io/npm/v/@nanmicoder/dsh-agent-teams?style=flat-square&amp;color=5B4CF0" alt="npm 版本"></a>
  <a href="https://dshfind.com/zh/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://img.shields.io/badge/%E7%94%B1%20dshfind-%E6%8E%A8%E8%8D%90-FFD700?style=flat-square" alt="由 dshfind 推荐"></a>
  <a href="https://dshfind.com/zh/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?lang=zh" alt="dshfind 评分"></a>
  <a href="https://dshfind.com/zh/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?metric=downloads&amp;lang=zh" alt="dshfind 下载量"></a>
  <a href="https://atomgit.com/NanmiCoder/dsh-agent-teams"><img src="https://atomgit.com/NanmiCoder/dsh-agent-teams/star/new_badge.svg" alt="AtomGit"></a>
</p>

## Fork 构建：DSH 0.4.1 与恢复的入口

这是 `trung1560x2/dsh-agent-teams` 的 fork。本地 **0.1.35** 构建恢复了全局 **Teams** 侧边栏入口和 **AgentTeams** 输入框按钮，并在上游 PR #414 的 0.4 工作区根目录修复之上增加了 DSH `0.4.1-alpha.1` 兼容支持。**0.1.35 未发布到 npm**；下文的 npm 版本指向上游包。有关 fork 变更、验证结果和本地安装，请参见 [FORK_NOTES.md](./FORK_NOTES.md)。如需安装此 fork 构建，请先运行 `pnpm pack`，再通过 DSH 桌面配置的插件管理器添加生成的 `.tgz`，或使用本 fork 的 Git 源。下文保留上游 npm 安装说明以供参考。

## 一句话，拉起一支协作团队

`dsh-agent-teams` 把当前 DeepSeek Harness 会话变成队长：自动拆解任务与依赖、分工给专业子 Agent，协作完成后汇总交付。

相比 DSH 自带子 Agent，它多了 3 件事：

- **先审后跑**：默认先生成成员阵容和任务依赖图，点 **确认并启动团队** 后才创建子会话并派工。
- **依赖自动调度与成员直连**：前置任务一完成自动解锁下一步，成员之间可直接互发消息，不用事事绕队长中转。
- **异构模型与原生实时面板**：按角色分配不同模型，在原生「团队协作」标签页实时看进度、依赖图与历史归档。

## 安装

需要 DeepSeek Harness `>= 0.1.2-alpha.2`（推荐 **`0.2.2-rc.5`**），完整测试清单见 [compatibility.json](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/compatibility.json)，更新记录见 [Releases](https://github.com/NanmiCoder/dsh-agent-teams/releases/latest)。

### 桌面端

在侧栏打开 **插件 → 添加插件**，输入下面的 npm 精确版本（**推荐**：安装后可直接在插件页开启原生**检查更新与一键在线升级**），安装后点击 **立即启用**，提示重启时重启应用即可：

```text
@nanmicoder/dsh-agent-teams@0.1.35
```

已通过 npm 安装的老用户，在 **插件** 页点 **刷新** 检查更新，选择 **0.1.35** 即可一键升级。

> [!IMPORTANT]
> - 首次从 npm 安装时请写明精确版本（`@0.1.35`）：桌面端自带的 pnpm 11 默认启用 24 小时发布等待期，新版发布首日不带版本号会装到上一个版本。桌面端内置独立的 Harness 内核，不受全局 CLI 影响。
> - 如需尝鲜仓库最新代码或暂无法访问 npm 镜像，也可粘贴 `https://github.com/NanmiCoder/dsh-agent-teams` 安装；注意未固定 commit 的 Git 安装**不支持** DSH 原生在线更新（之前用 GitHub 地址安装的老用户，卸载后改用上方 npm 精确版本重装即可获得后续一键更新）。

### CLI / Web

```sh
# 1. 安装 DeepSeek Harness（已安装可跳过）
npm install --global @deepseek-ai/dsh@0.2.2-rc.5

# 2. 为对应 profile 安装插件（将 `web` 换成你实际使用的 profile）
dsh plugin --profile web add --save-exact @nanmicoder/dsh-agent-teams@0.1.35
# 或直接从 GitHub 安装：
# dsh plugin --profile web add github:NanmiCoder/dsh-agent-teams
```

**安装或升级后，务必重启该 profile 的 Harness 进程并刷新浏览器。** 若镜像源尚未同步，可在命令后追加 `--registry=https://registry.npmjs.org`。源码构建、Alpha 测试或 `0.1.0-*` / `0.1.1-*` 旧宿主见[维护指南](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/maintenance-workflow.md)。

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

## 常用配置

默认开箱即用，如需覆盖可在 profile 的 `cordis.patch.yml` 中配置 `agent-teams`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `stateDir` | `.agent-teams` | 团队状态目录名（位于工作区下） |
| `memberProvider` | `spawn` | 子 Agent 运行后端（`spawn` / `fork`），**不是** LLM provider |
| `memberModel` / `memberLlmProvider` | 沿用队长路由 | 可选：覆盖成员默认模型及其 LLM provider |
| `memberMaxDepth` | `0` | 成员相对委派层数上限；设为 `>= 1` 时还须调高宿主 `subagent.maxDepth >= 2` |
| `maxMembers` | `8` | 单个团队的成员人数上限 |
| `slashCommand` | `true` | 设为 `false` 可关闭 `/agent-teams` 入口，仅保留自然语言触发 |

`toolPolicies`、`fallback`、`executionPrompt`、命名多角色 `profiles` 与质量门禁见 [docs/usage.md](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/usage.md)。

## 已知限制

- 一个队长同一时间只能带一个活动团队。
- 状态基于本地文件并在单 DSH 进程内串行操作，不协调多进程同时修改同一团队。
- 面板如实展示磁盘持久化状态；若模型完成工作但漏调状态更新，队长会以 `agent_teams_status` 为准汇总。

## 文档与开发

| 指南 | 内容 |
| --- | --- |
| [使用指南](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/usage.md) | 架构、14 个工具、状态机、`toolPolicies`、多角色 `profiles`、Web UI 与质量门禁 |
| [维护与发布](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/maintenance-workflow.md) | 源码安装、Alpha 测试、兼容策略与旧宿主处理 |
| [验证指南](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/verification-guide.md) | 离线、组合、真实 e2e 与 GUI 验证 |
| [插件开发与 Skill](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/developing-dsh-plugins.md) | DSH 插件开发指南；安装 Skill：`npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` |

```sh
pnpm install && pnpm build && pnpm verify
```

## 许可证

本项目采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](./LICENSE)，不向 Anthropic 及第 2 条列明的其他主体授予任何权利。独立开发者为自身且与 Anthropic 无关的目的使用本项目时，可以自行选择工具。

截至提交 `1a75e07` 已按 MIT 发布的内容继续适用[原 MIT 许可声明](./LICENSE-MIT)。第三方材料保留各自的许可证。
