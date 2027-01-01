# 使用指南（详细）

本文档收纳 dsh-agent-teams 的详细使用内容：工作原理、Web UI 行为、工具一览、配置与已知限制。README 只保留简介与快速上手。

## 工作原理

`dsh-agent-teams` 复用 DSH 的能力接缝（capability seam），不依赖 workflow 引擎：

| DSH 能力 | AgentTeams 用法 |
|---|---|
| `ctx.tools` 注册表 | 注册 AgentTeams 业务工具（当前共 23 个，含模板与按成员控制等队长专属工具）；按会话身份限制模型可见工具 |
| `ctx.subagents.startContinuable()` | 创建成员：durable 可续聊子代理，带成员 persona |
| `ctx.subagents.followup()` | 唤醒收件成员（消息进入其下一轮次） |
| 持久化团队成员表 + `ctx.agents` | 前者保存 durable 成员身份，后者提供真实 `running / idle / ready` 活动状态（不依赖易变的子代理目录投影） |
| `agent/status` | 成员进入 idle 后触发共享任务池自动续领与下一轮唤醒 |
| `ctx.systemPrompt.section()` | 按初始队长/成员身份提供精简的固定核心策略；模板目录固定保留 |
| Web server 路由注册 | 活动面板数据路由 `/plugins/dsh-agent-teams/state`、经认证的模板/成员控制/运维/安全路由 + 鲸鱼图片静态服务（`webServer`/`httpServer` 双键兼容，见下） |
| 文件系统 | 团队状态持久化在 `<workspace>/.agent-teams/<teamId>/` |

数据链路：工具执行 → 磁盘状态（真相源）→ host 快照路由 → 浮层 1s 轮询渲染；会话日志同时写入 `agent-teams/*` 事件（审计/重放/复盘）。

> **内测版本兼容**：npm `latest`（`0.0.1-rc.1`）的服务键仍是 `ctx.httpServer` / `ctx.workspace`，后续 `next`（`rc.2`）重命名为 `ctx.webServer` / `ctx.workspaceRegistry`。插件对两组键都做了探测（新键优先、旧键回退，`internal/service` 事件同时监听两组），两个版本都能注册路由。

### Web UI

- **原生「团队协作」标签页与全局只读控制台**：在新宿主上，从当前聊天标题栏或回复下方的团队卡片点击 **查看团队** 即可打开原生「团队协作」标签页（宽屏并排、窄栏堆叠，关闭标签页不会停止团队），并支持跨工作区全局只读 Team Console。旧宿主继续回退到右上角活动浮层。
- **跟随宿主语言**：插件注册独立的 `agentTeams` locale namespace，并通过 Slot 的官方 `locale` seat 获取翻译函数；对话卡片、活动面板、动态状态摘要、历史标识和无障碍文案都会随 Harness 在简体中文/英文之间实时切换。英文是缺失词条的官方回退语言，插件不读取 DOM 猜测语言，也不修改宿主源码。
- **右上角活动面板**（`shell.overlay` 非模态浮层）：团队创建后自动展开；默认停靠在会话右侧，高度随内容增长，达到视口安全上限后才在面板内部滚动，不用空白填满屏幕。面板可切换为浮动窗口后拖拽，停靠态支持左边缘调宽，浮动态还支持底边和右下角调整大小；只有用户主动纵向缩放后才固定浮动态高度。位置、手动尺寸和停靠模式会在刷新后恢复；标题栏的收起按钮会折叠为右上角小浮标（团队数 + 活动脉冲点）。每个团队展示队长、分段总进度、状态统计、可折叠成员树和紧凑任务 DAG。DAG 以真实 SVG 曲线连接依赖，悬停或键盘聚焦可预览完整上下游链，点击固定，`Esc` 取消；选中节点会显示负责人、未满足前置、下游解锁信息和该任务使用的模型。运行中的任务节点与派工标签会直接标出模型短名，成员行保留完整 `provider/model`。成员行展示职业头像、角色、实时状态和任务标签，点击可打开成员子会话。
- **小鲸鱼形象**：队长/成员头像为 DeepSeek 小鲸鱼职业插画（`assets/agent-teams/`，8 角色 + 6 动作），按角色关键词匹配；状态动作小图随成员状态切换并带动画（工作浮动 / 空闲呼吸 / 未知思考），未读消息头像外圈光晕；遵循 `prefers-reduced-motion`。
- **会话跟随**：面板只显示**当前会话**的团队（按 captainSessionId 匹配）；新建会话面板自动收起，切回团队会话恢复。
- **对话流卡片**：团队创建时对话流出现轻量卡片（成员一览、点击跳转成员会话、"活动面板"按钮可重新激活已关闭的浮层）。
- **历史复盘**：`agent_teams_delete` 将团队**归档保留**（`<stateRoot>/archive/<teamId>/`，成员、任务、依赖图和邮箱完整留存）；结束团队时成员会被标记为 removed，但仍保留在 Harness 的子代理目录中供历史会话寻址，后续唤醒则继续被拒绝。历史快照保留整支队伍，并以空闲/已交付状态展示。即使旧会话没有对话流卡片，重启后选择该队长会话也会做一次轻量冷发现，恢复成员树与 DAG；点击成员可打开其持久化会话记录。

### 团队状态文件

```
<workspace>/.agent-teams/<teamId>/
├── team.json            # 团队记录：成员、任务（含依赖）、任务序号
└── inbox/
    ├── captain.jsonl    # 队长邮箱（成员 → 队长）
    └── <member>.jsonl   # 每个成员一个邮箱（JSONL）
```

任务状态机：`pending → claimed → in_progress → completed | failed | cancelled`。每次执行携带单调 `attempt` + 唯一 `attemptId`；转派先使旧 attempt 失效，再中断并等待旧成员安静，因此迟到更新无法覆盖新结果。转派进行中的任务时，接手成员会收到前任通过 `agent_teams_update_task(status="in_progress", output=...)` 主动记录的有界交接进度。领取前校验依赖，并禁止成员同时拥有两个未完成任务。

旧 `kind=work` 任务仍可用自由文本完成。质量 kind（`requirements` / `implementation` / `verification` / `review` / `repair` / `integration`）走结构化合同：创建时要有 objective 和 acceptance；实现/修复还要有 `inScope` 与 `verify`。`review` / `requirements` 只有 `verdict=pass` 才能 `completed`；`needs_revision` / `reject` 必须 `failed`，并带至少一条 finding。审查失败后系统自动创建不依赖 failed review 的 repair + 下一轮 review。第一版范围控制是完成时审计（对照调用方提交的 `changedPaths`），不是 host 写入拦截。halted 团队不能被普通 `create_task` 静默恢复，必须 `agent_teams_resume` 或 `create_task({ resume, resumeReason })`。质量模式下人只提供目标和约束；默认任务顺序是 requirements → implementation → verification → review → integration，审查合同审的是实现是否过关，不要把“请提交 needs_revision”写进任务。`halted` 表示人停止了团队，`escalated` 只表示自动循环到上限，两者不是一回事。详情见 `docs/quality-gates.md`。

## 工具一览

| 工具 | 作用 |
|---|---|
| `agent_teams_create` | 创建团队，调用者成为队长（一个队长同时只带一个团队） |
| `agent_teams_add_member` | 拉成员入队（spawn 可续聊子代理 + 成员 persona） |
| `agent_teams_remove_member` | 安全移除成员：撤销 attempt、回收其未完成任务、等待中断收敛后重新调度 |
| `agent_teams_create_task` | 创建任务，支持合同字段、`dependencies`、`assignee`；halted 时默认拒绝，除非显式 `resume` |
| `agent_teams_reassign_task` | 原子重试/转派任务；`assignee=captain` 表示队长安全接管 |
| `agent_teams_claim_task` | 领取任务（校验依赖；队长可代领，成员只能领自己的/未指派的） |
| `agent_teams_update_task` | 携带当前 `attempt_id` 推进任务；质量 kind 按 verdict / acceptanceResults / commandsRun / changedPaths 拒绝非法 completed |
| `agent_teams_amend_task` | 队长专属：改写非终态质量任务的 objective/acceptance/verify/inScope/outOfScope（合同本身写错导致无法诚实完成时）；写入 revisions ledger，审查通过后冻结。成员不可用 |
| `agent_teams_send_message` | 任意成员→任意成员/队长：消息直达对方邮箱并唤醒对方（无队长转发；拒绝冒名 `from`） |
| `agent_teams_status` | 团队全景：kind/round/verdict、coverage matrix、escalated、halt/resume 状态 |
| `agent_teams_resume` | 显式恢复 halted 团队，必须带非空 reason；不重建已取消任务 |
| `agent_teams_delete` | 结束团队：打断成员，团队目录**归档保留**（任务与依赖图、邮箱完整留存） |
| `agent_teams_list_templates` / `agent_teams_get_template` | 队长专属：列出（含内置与自定义）或读取一个可复用团队模板定义 |
| `agent_teams_save_template` | 队长专属：把现有团队快照为新模板，或直接保存显式定义；指定 `template_id` 可覆盖自定义模板并递增版本；保存本身不创建、批准或启动团队 |
| `agent_teams_delete_template` | 队长专属：删除自定义模板（内置只读，需先复制）；删除立即生效、无撤销 |
| `agent_teams_create_from_template` | 队长专属：从模板暂存一个待审团队；只允许 `approval: "required"`，不会自动批准、创建成员或调度 |
| `agent_teams_agent_controls` | 队长专属：只读的按成员控制快照（成员/任务可操作性与状态），不修改状态 |
| `agent_teams_stop_member` | 队长专属：只停止指定成员，取消其未完成任务、排空其子代理后代、尝试打断当前回合并投递一条持久通知；其他成员不受影响 |
| `agent_teams_retry_task` / `agent_teams_retry_member` | 队长专属：把符合条件的失败/已取消任务（或该成员名下全部符合条件的任务）重置为新 attempt；不重跑已完成任务，不降低 attempt 计数 |

`agent_teams_add_member` 默认不需要模型参数：成员沿用队长当前 LLM provider/model 时，会一并快照队长当前思考强度。用户明确要求某个角色使用其他模型时，可以同时传入可选的 `provider` + `model`；只覆盖 `model` 时沿用队长当前 LLM provider。provider 或 model 任一改变时，思考强度自动使用目标模型默认档；用户明确要求某个成员使用特定强度时，可以传入可选的 `reasoning_effort`（目标模型支持的档位 id，或 `"default"` 表示强制使用模型自身默认档）。插件不会为每个成员发起二次选择或弹窗。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖：

```yaml
- id: agent-teams
  config:
    stateDir: .agent-teams        # 团队状态目录名（工作区下）
    memberProvider: spawn         # 子代理运行后端（spawn / fork），不是 LLM provider
    memberModel: deepseek-v4      # 可选：成员模型覆盖
    memberMaxDepth: 1             # 成员相对委派上限（0=禁止，1=成员的直接子代理）；还需宿主 subagent.maxDepth ≥ 成员深度+1
    maxMembers: 8                 # 团队人数上限
    maxConcurrentTasks: 8         # 同时处于 claimed/in_progress 的任务上限；0 = 不限制（默认 8）
    maxTaskRetries: 2             # 瞬时失败自动重试同一任务的次数上限；0 = 关闭（默认 2）
    retryBaseDelayMs: 1000        # 首次自动重试前等待毫秒数，之后指数增长（默认 1000）
    retryMaxDelayMs: 30000        # 单次退避等待上限毫秒数，不得小于 retryBaseDelayMs（默认 30000）
    slashCommand: true            # 设为 false 可关闭 /agent-teams 确定性入口，仅保留自然语言触发
    executionPrompt: |            # 注入成员 persona 与每次任务派工
      The document does not need to record the process; it should only record facts, unless I explicitly request the process to be recorded.
      The product interface should present the intended outcome, not reveal the reasoning process.
    fallback:                     # 主模型不可用时的第二选择
      provider: openai
      model: gpt-5.5
    toolPolicies:                 # #59 部署方声明的可复用成员工具策略（可与内置预设同名覆盖）
      researcher:
        allow: [read, glob, grep] # 只保留这些全局工具（四个协调工具自动加入）
      implementer:
        deny: [web_search]        # 只移除这些全局工具
      tester:
        allow: [read, glob, grep, bash] # 示例：覆盖内置 tester，只允许 POSIX shell
```

`memberMaxDepth` 是**成员相对**的委派层数上限（`0` = 禁止），而宿主 `subagent.maxDepth` 是**绝对深度**上限（默认 `1`）。成员本身已处于宿主深度 `1`，因此实际可用后代层数为 `min(memberMaxDepth, max(0, hostMaxDepth − memberDepth))`：只把 `memberMaxDepth` 设为 `1` 而不调整宿主设置时，成员仍然无法委派。要放行一层后代，请在 **Plugins → Subagent → Limits → “Maximum recursion depth”** 把宿主递归深度调到至少 `2`（等价于 profile 的 Cordis patch 中 `subagent` 条目写 `config.maxDepth: 2`）；委派工具若显式配置了自己的 `maxDepth`，以工具为准，宿主设置的改动在下一次委派尝试时生效。宿主因深度拒绝时会返回可操作的错误，直接给出本次尝试深度与需要调到的值。

### 内置角色工具预设

无需在 `toolPolicies` 中声明即可使用以下预设。`role` 名称去首尾空白并忽略 ASCII 大小写后**精确等于**预设 id 时自动生效；例如 `Reviewer` 生效，`code reviewer` 不生效。所有创建入口共用同一个解析器：`agent_teams_add_member`、内联 `plan`、profile 成员行；`agent_teams_create` 的自动调度和恢复重派（spawn 或 fork）都沿用最终保存的同一过滤器。

| 预设 id | 自动允许的全局工具 | 自动拒绝的全局工具 | 适用边界 |
| --- | --- | --- | --- |
| `reviewer` | `read`、`glob`、`grep` | 全部写入工具（`write`、`edit`、`apply_patch`）、shell（`bash`、`pwsh`）、终端、网络等未列入 allow 的工具 | 纯只读检查，不能直接编辑文件或执行命令 |
| `tester` | `read`、`glob`、`grep` + 宿主平台的原生 shell（Windows 为 `pwsh`，其他平台为 `bash`；宿主同时注册的另一种 shell 也允许） | 全部写入工具（`write`、`edit`、`apply_patch`）、非原生 shell（宿主未注册时在启动重试中移除）、终端、网络等未列入 allow 的工具 | 可读取文件并执行测试命令，但没有直接编辑文件的工具 |
| `coder` | `read`、`glob`、`grep`、`write`、`edit`、`apply_patch` | shell（`bash`、`pwsh`）、终端、网络等未列入 allow 的工具 | 可读取和修改文件，不提供命令执行工具；宿主未注册 `apply_patch` 时仅在启动重试中移除该可选工具 |

- 四个协调工具始终自动加入，队长专属工具始终拒绝；预设不能重新打开它们。
- 显式 `tool_policy` 优先于角色预设，例如 `role: reviewer` 搭配 `tool_policy: coder` 会按 coder 生效。部署方在 `toolPolicies` 中声明同名 id（如 `reviewer`）会整体覆盖内置预设，不会与内置 allow 列表合并；自定义策略保持原有校验和语义。
- 默认安全且向后兼容未知角色：没有匹配预设、也没有显式 `tool_policy` 的角色（如 `researcher`）保持原先的工具集与记录结构。队长若需限制这些成员，可显式选 `tool_policy`。已有策略（显式策略或已生效的内置预设）不会被仅改角色静默放宽或替换；staged 成员省略 `tool_policy` 时保留现有策略。无策略的旧成员仅在角色改到预设名时获得对应预设；`agent_teams_edit_plan` 中显式传入空字符串 `tool_policy: ""` 会清除现有策略，并按清除后的角色重新解析预设（非预设角色回到原有默认工具集）。
- 生效的预设 id 同样保存为 `toolPolicy`（如 `reviewer`），解析后的完整 allow/deny 保存为 `toolFilter`；外层 `agent_teams_status` / `add_member` / `edit_plan` 显示该 id，重启后重放同一过滤器。启动时的宽容重试只会移除**未被覆盖的内置预设**明确标为可选且宿主报告未知的 allow 名（tester 的备用 shell、coder 的 `apply_patch`）；必需工具、四个协调工具和任何部署方策略的 allow 名都不会被移除，未知工具导致失败而不是静默放宽。

**安全边界（重要）：** 以上是全局工具对模型的可见性与调用限制，不是 OS 沙箱、文件系统 ACL 或命令白名单。`reviewer` 没有 shell 或写入工具，但读取工具仍受宿主自身权限约束；`tester` 的原生 shell 是任意代码执行，能够运行测试，也**可能间接修改源文件或访问网络**，本插件无法在现有策略层内约束 shell 内的具体命令；`coder` 可经宿主文件工具读写文件，但本插件也不限制宿主允许访问的路径范围。需要强隔离时，请配合宿主/OS 的沙箱、只读挂载、独立工作树和最小权限账号。

自定义 `toolPolicies` 的 id 由部署方声明，成员只能按 id 选择：`agent_teams_add_member` 的 `tool_policy`、内联 `plan` 的成员行，或 profile 成员行的 `tool_policy`。队长模型不能提交原始 allow/deny 列表，也不能在运行时新建策略。队长专属工具始终被拒绝且无法通过 allow 列表重新打开；四个协调工具（`agent_teams_claim_task`、`agent_teams_update_task`、`agent_teams_send_message`、`agent_teams_status`）始终可用，策略也不允许拒绝它们。未知 id、空策略或空列表会在挂载时或写入成员前直接失败，不会留下成员或可恢复的孤儿会话。生效的策略 id 与解析后的过滤器会写入 `team.json`（`toolPolicy` / `toolFilter`），`agent_teams_status` 显示策略 id；重启后由子会话持久 descriptor 重新应用同一过滤器。未匹配预设且未配置策略的成员保持原有工具集与记录结构。

最终优先级为：成员显式 `provider` + `model` / `model` → `memberModel` → 队长当前路由。成员沿用队长当前 provider/model 时继承队长的思考强度；provider 或 model 任一改变时自动使用目标模型的默认档。显式 `reasoning_effort`（目标模型支持的档位 id，或 `"default"`）优先，并在目标 provider/model 上创建前校验；不兼容时成员创建会明确失败。最终生效的 provider/model/思考强度会写入 `team.json`，供状态查询和成员冷恢复使用。


## 瞬时失败重试、并发上限与恢复检查点

四个可选字段及其默认值见上面的配置示例；它们是插件级配置，由部署方在 `cordis.patch.yml` 设置，模型不能通过工具参数改写。挂载时会校验：`maxTaskRetries` 为 `0..100` 的整数，`retryBaseDelayMs >= 1`，`retryMaxDelayMs >= retryBaseDelayMs`，`maxConcurrentTasks >= 0`；非法值使挂载失败，不会静默关闭保护。

- **有界自动重试。** 仅对成员的终态瞬时失败生效：宿主自己的请求级重试已经耗尽并发出 `agent/error` 后，插件才接管，不在中途重复发请求。可重试代码为 `EMPTY_RESPONSE`、`INVALID_TOOL_ARGUMENTS`、`RATE_LIMIT`、`SERVER`、`TIMEOUT`、`TRANSPORT`、`STREAM_CLOSED`。`AUTH`、`QUOTA`、`CONTEXT_WINDOW_EXCEEDED`、`MAX_TOKENS`、`UNKNOWN` 等永久或需人工处理的失败不自动重试。
- **同一任务、同一成员、预算持久化。** 一次自动重试把原任务从开放 attempt 释放回 `pending`，清掉旧 `attemptId` 与未完成结果，仍在同一 `assignee` 上，并把 `retryCount` 加一；不会新建任务或成员。第 `n` 次重试（从 1 起）等待 `min(retryMaxDelayMs, retryBaseDelayMs × 2^(n−1))` 毫秒。`retryCount` 是任务累计已用自动重试次数，`retryAfter` 是等待中任务的到期时间戳（毫秒），`retryCode` / `retryReason` 记录最近一次瞬时代码与摘要；这些字段随 `team.json` 持久化，自动派发新 attempt 时保留历史并清除 `retryAfter`。预算不因进程重启、新一轮对话或调度器重新进入而重置；达到上限或遇到永久错误后任务保持 `failed`，按原流程向队长终态汇报一次，不再自动派发。需要人工继续时仍由队长使用 `agent_teams_reassign_task` 显式重试/转派；人工操作不受自动预算限制。
- **并发上限。** `maxConcurrentTasks` 限制每个团队中状态为 `claimed` 或 `in_progress` 的任务总数，包括冷恢复仍持有的开放 attempt；达到上限时调度器保留 `pending` 任务及原指派，不新建 attempt、不派工，成员保持空闲。任务完成或释放并产生空闲边沿后，调度器会唤醒所有等待成员争用空出的槽位，同一成员仍串行处理，且每个成员最多持有一个开放任务。默认 `8` 为已有团队保留足够并行度；设为 `0` 关闭上限。调低上限不会取消已经运行的任务，只会阻止新的领取，直到活跃数回到上限以下。
- **重启恢复检查点。** 不引入第二份数据库：`<stateDir>/<teamId>/team.json` 的原子写入就是权威持久检查点，保存成员身份、任务依赖与状态、已完成结果、`attempt` / `attemptId`、自动重试预算及 `retryAfter`。退避定时器本身只在进程内存中，重启后会根据持久化的 `retryAfter` 重新装定时器（已过期则立即具备派发条件）；进程切换后团队仍按原有运行控制规则先暂停，需显式恢复/准入后调度继续。已 `completed` 的任务与其输出不会在恢复时重跑，成员名额和任务 id 沿用原记录，不会为已完成的成员或任务重新登记；只有未完成的同一任务在同一成员上进入下一个 attempt。v0.3 在此之上增加派生的元数据边车与显式恢复写回围栏（见下文与[恢复契约](./recovery-contract.md)）；`team.json` 仍是唯一权威，恢复不保证恰好一次的工具副作用。

## 团队模板、成员观测与整队控制（v2）

### 从模板起草团队

打开输入框工具栏的 **模板**（英文界面 **Templates**），或在团队控制台顶部或就绪空状态点击 **用模板起草**。内置三个起点：

| 模板 | 英文界面 | 建议角色数 |
| --- | --- | --- |
| 调研与分析 | Research & synthesis | 3：调研负责人、证据分析、批判性审查 |
| 功能开发 + 评审 | Build + code review | 4：技术负责人、实现、代码审查、验证 |
| 测试与质量保障 | Testing & QA | 4：测试负责人、自动化、探索性测试、回归审查 |

选中模板后，可以编辑团队目标、每个角色的名称和职责、任务说明，也可以移除或新增角色；此对话框支持 **1–8** 个角色，插入后还能在输入框中补充，实际组建仍受 `maxMembers` 等团队配置约束。

**插入到输入框** 会用生成的草稿**替换**当前输入框文本（不是追加），发送前仍可编辑。模板只是可编辑草稿：不会自动发送消息、批准计划、创建成员或任务，也不会写入 `team.json`。插入的文本是请队长先检查当前团队状态、再准备待审批计划的请求；已有团队时应继续原团队而不是重建。仍须由你手动发送，检查队长提交的 staged 计划并明确审批，才会创建成员并启动调度。

### 成员观测

成员列表与成员检查器显示主机回报的信息，不根据浏览器推测：

- **实时状态**：工作中、自动重试等待中、恢复中、待命、已暂停、已停止，以及未知、尚未创建、已移除、历史等生命周期状态。具体可用值以主机快照为准。
- **模型**：主机报告时显示实际生效的 provider/model 路由与思考强度；未报告时不补造。
- **已记录耗时**：主机遥测累计的 LLM 与工具执行时间（悬停可看分项），不是墙钟在线时长，也不包含未被遥测记录的时间。
- **错误**：最近一次由主机记录的错误，展示前先脱敏；这不表示主机已保存完整原始错误。

### 整队控制

成员检查器的 **团队控制** 标明“作用于整个团队”。它只调用已有的团队 pause / resume / halt 路由，并跟随主机快照决定按钮是否可用；不可用时会禁用并在提示中说明原因（例如尚未审批启动、已归档/只读、已暂停或已停止、操作进行中、没有可停止的活跃工作）。

| 按钮 | 行为 |
| --- | --- |
| **暂停团队** | 在团队运行或部分活跃时暂停整队后续调度；暂停状态写入团队检查点，重启后仍先保持暂停，须显式恢复。 |
| **恢复运行 (N)** | 仅在已暂停、已停止或部分失败后可用；括号中的 N 是可恢复时准备唤醒的成员数，不是任务数。部分恢复失败后按钮变为 **重试恢复 (N)**；同一运行时 epoch 内的失败重试复用同一个幂等 `requestId`，避免重复恢复。 |
| **停止团队…** | 需要二次确认。确认框列出将受影响的未完成任务数（非 completed / failed / cancelled）和正在工作的成员数。停止沿用现有整队 halt 语义：取消队长当前回合、打断可继续成员、取消未完成任务并冻结后续调度；不会删除团队，已完成结果保留。 |

整队控制仍不提供按成员操作；v0.3 的按成员消息、停止与重试见下节。整队恢复不会重建已完成成员或重跑已完成任务；需要重试具体失败/取消任务时，也可使用按成员重试工具，或仍由队长用 `agent_teams_reassign_task` 等任务工具显式转派。

## v0.3：模板库、按成员控制、资源治理、安全与恢复

本节对应当前未发布的 fork 构建 `0.3.0`。这些能力在已验证宿主上仍是实验性功能，契约文档是边界说明；`README` 与 [v0.3 验证证据](./v0.3-verification-evidence.md) 列出了实际跑过与没有跑过的内容。最小配置示例（全部可选，示例费率不是供应商报价）：

```yaml
templateStorePath: 'D:/agent-teams/templates.json'   # 可选；默认 <DSH_HOME>/agent-teams/templates.json
security:
  mode: hardened                         # standard（默认）| hardened
  memberSandbox: workspace-write         # read-only | workspace-write（默认）| danger-full-access
budgets:
  warningRatio: 0.8
  teamDefaults: { maxTokens: 200000, maxWallTimeMs: 3600000, stallTimeoutMs: 300000, stallGraceMs: 60000 }
  members:
    reviewer: { maxTokens: 50000 }
  modelRates:
    example-model: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
worktrees:
  enabled: true
  members: [coder, tester]               # 省略=全部活动成员；[]=不隔离
operations:
  pollIntervalMs: 2000
```

`templateStorePath` 示例路径仅作演示，应指向工作区之外的共享位置。`operations` 可覆盖 `stateDir`、`budgets`、`worktrees`；顶层 `budgets`/`worktrees` 与 `operations` 中的对应项合并，`operations` 优先。

### 可复用模板库与 AI 保存模板

- 内置只读模板：`builtin-research`（Research Team，队长规划，3 名成员）、`builtin-code-delivery`（Code Delivery Team，种子规划，4 名成员、5 个质量门禁任务）、`builtin-qa-review`（QA Review Team，队长规划，2 名成员）。内置模板不能改写或删除，可复制为自定义模板再编辑。
- 自定义模板保存在 `templateStorePath`（默认 `$DSH_HOME/agent-teams/templates.json`），跨工作区和重启复用；每库最多 100 个。写入经进程内串行队列、独占 `.lock` 与原子替换；损坏文件会被隔离为 `.corrupt-<timestamp>-<rand>` 后按内置/空库继续，损坏原件保留。
- 模板只包含可复用定义（目标、阵容、可选的种子任务图），不包含运行时状态。`agent_teams_save_template` 可从现有团队快照，或直接保存显式定义；指定 `template_id` 覆盖自定义模板并递增版本。保存绝不会创建、批准或启动团队。快照会剥离运行数据并做基于模式的尽力脱敏；这不是完整的密钥扫描，直接保存的定义按作者原文存储，别把凭据写进模板。
- `agent_teams_create_from_template` 只能暂存一个 `awaiting_review` 的团队草案（仅 `approval: "required"`），仍需用户审查与确认；不会自动批准、生成成员或调度任务。
- 认证 Web 路由基址 `/plugins/dsh-agent-teams/templates`：列出/创建/读取/更新/删除、`/:id/duplicate`、`/:id/instantiate`、`/snapshot`；界面在模板库与保存团队对话框中使用它们。完整字段、校验与错误码见[模板库契约](./template-library-contract.md)，浏览器夹具证据见 [template-studio-verification](./template-studio-verification/browser-report.json)。

### 按成员消息、停止与重试

- 成员检查器可向选中成员直接发消息，并只停止或重试该成员；v2 的整队控制仍保留。界面只在可编辑的实时视图中挂载这些控件，不会在渲染时发 POST，EN/ZH 文案对齐。
- **停止成员**（`agent_teams_stop_member` / `POST /agent-teams/stop-member`）只作用于该成员：取消其全部未完成任务，排空其子代理后代，尝试打断当前回合并尝试投递一条持久控制通知；其他成员和已完成工作不受影响。返回的中断/通知布尔值只表示宿主调用结果，不是“模型已读到”的证明。若取消已提交而中断或通知失败，会返回 `interrupt_failed` 和已取消任务；任务保持取消并带停止围栏，用同一停止意图重试可继续清理。
- **重试任务/成员**（`agent_teams_retry_task`、`agent_teams_retry_member`）只接受运行中、未 halted、非 staged 团队中分配给活动非队长成员的 `failed`/`cancelled` 任务，且依赖必须已完成。重置会清空旧输出/裁决/证据并撤销旧 attempt（迟到写回被拒），`attempt` 计数只增不减；依赖暂未满足时保持持久 `pending`，返回的 `started` 仅表示观察到的领取状态。没有可重试任务时返回 `no_retryable_tasks` 且不改状态。
- 带 `requestId`（`request_id`）的控制调用把首个响应存为该团队 `controlReceipts` 的最新 100 条，跨重启有效：同键、同动作、同语义负载返回原响应并标记重放，不二次修改；同键不同动作/负载返回 409 `idempotency_conflict`，损坏回执返回 500 `receipt_corrupt`。超过 100 条被淘汰后的极晚重放可能再次执行。界面在结果不明确时复用稳定 `requestId`。认证路由以 `/plugins/dsh-agent-teams` 为基址：`/agent-controls`、`/message`、`/stop-member`、`/retry-task`、`/retry-member`；快照只读。详见[按成员控制契约](./agent-controls-contract.md)。

### 资源预算、估算成本与停滞告警

- 资源治理器是纯确定性引擎，运行时按 `operations.pollIntervalMs`（默认 2000 ms，允许 50–3600000）读取会话遥测并持久化到 `<stateRoot>/<teamId>/operations-governance.json`。仅记录正的增量；计数下降按重置处理。
- `maxTokens` 统计四类互不重叠的 token：未缓存输入、输出、缓存读取、缓存写入。`maxCostUsd` 必须配合显式 `modelRates`，按每条事件自己的模型费率以 BigInt 十进制精确计算；没有配置费率就没有估算，部分类别未定价时给出已定价部分的下界并计入 `unpricedTokens`。插件不查询供应商价格，估算不是账单。
- 每名成员独立处于正常/接近上限/已耗尽；警告比例为 `warningRatio`（默认 0.8），达到限额即耗尽。墙钟从首次消耗起算；停滞先软警告，再到硬耗尽（`stallTimeoutMs` + `stallGraceMs`，默认宽限 0）。心跳不算进展，只能让警告在宽限期内不升级；有意义的进展可清除软警告，硬耗尽不可逆，需重置成员开启新纪元。
- 治理器只产生“停止该成员”的提议，由运行时经现有受保护 `stopMember` 取消违规成员，不是立即硬杀。`executedActions` 记录本进程内已尝试的动作，不等于已确认停止；处理失败记录在 `enforcement.actionErrors`，本进程不自动重试，后续进程可重试未终结动作。成员覆盖的数字替换默认值，`null` 关闭该维度，未设置即不限额。字段、动作与语义详见[资源治理契约](./resource-governor-contract.md)。

### Git 工作树隔离与受控集成

- 工作树默认关闭；`worktrees.enabled: true` 后默认覆盖全部活动成员，可用 `members` 限定。只有调度器派发成员时才会按需准备工作树，队长自己的工作目录不变，未选中成员保持原样。
- **隔离的含义是不同工作目录 + 插件生成的独立本地分支，不是 OS 沙箱或访问控制边界。** 所有工作树共享仓库对象库、引用、hooks 与配置；成员进程仍可写绝对路径或直接运行 Git 绕过。
- 检查点只由显式操作触发：工作树干净时无操作，有冲突时拒绝，脏工作不会被自动提交。集成先由 `plan_integration` 生成方案，再由用户显式确认 `integrate`；仅以快进或干净合并更新指定的、已存在的本地分支，且目标分支不能在任何工作树中检出。冲突/过期/非法目标不产生部分更新；从不 push、fetch、发 PR、打标签或发布，也不自动解决冲突或 rebase/cherry-pick。
- 清理是显式操作：活跃成员、脏、未合并、被锁、移动或篡改的工作树默认拒绝。每次调用显式 `force` 只豁免脏/未合并，仍需所有权与锁检查，可能丢弃插件分支上的工作。`recoverWorktrees` 不会自动 force 或丢弃脏工作；中断的创建/清理按持久授权恢复。
- 记录替换带有限重试（默认最多 24 次，仅对 `EPERM`/`EACCES`/`EBUSY`/`EEXIST` 重命名错误做带上限的抖动退避），失败时保留原完整记录并暴露 `needs_attention`，不会就地截断活动记录；重试耗尽仍可能可见失败，多写入者不是 compare-and-swap。
- 运行时只在 Windows + Node v24.24.0 + Git 2.54.0 上探测；POSIX 路径/大小写语义、旧 Git（无 `merge-tree --write-tree`）、网络文件系统、真实宿主子进程与长时间真实模型会话未验证。详见[工作树隔离契约](./worktree-isolation-contract.md)与[运行时运维契约](./runtime-operations-contract.md)。

### 标准与加固安全模式

- `security.mode: standard`（默认）继承旧行为：角色工具预设仍是模型可见的名称过滤，不是 OS 沙箱；不做逐调用审批或沙箱请求，只做尽力审计。
- `security.mode: hardened` 要求宿主注册工具前/后置钩子；注册失败则拒绝启动。经宿主工具管线执行的成员及后代调用按风险分类：读取与协调允许；文件写入、shell、网络及未知工具每次调用都必须取得用户对本次调用的宿主审批；审批拒绝、取消或不可用一律失败关闭。`run_code` 与 `execute_tool` 这类复合工具在请求审批前就统一拒绝。
- 加固模式在决策前写 `tool_attempt` 审计；审计不可用时拒绝有风险的工具。审批走宿主已有的单次询问接缝，插件不自行调用 `approval.request`；每次批准只对当次调用有效。若宿主沙箱可用，插件会按成员请求一次性沙箱模式事件：`read-only`、`workspace-write`（默认）或 `danger-full-access`。这里的沙箱由宿主提供且仅限文件系统：同一内核/账户权限，不隔离网络、进程、系统调用、设备或凭据；`danger-full-access` 不请求任何文件系统限制；界面显示的是宿主报告的可用性与执行范围，不是完整隔离保证。
- 审计文件 `<workspace>/<stateDir>/security-audit.jsonl` 只记元数据（不记参数、结果、提示词或命令），尽力脱敏，权限 0600，分段轮转（4 段 × 131072 字节，丢最旧），是有损诊断而不是取证日志或密钥保管库。`GET /plugins/dsh-agent-teams/security` 读取只读快照与限制说明。
- 证据边界：`scripts/probe-real-host-security.mjs` 挂载解包的真实 DSH `0.4.1-alpha.1` `ToolsService`，但在真实审批接缝处使用进程内桩；没有端到端验证已安装桌面的审批对话框、“永不询问”持久化、真实 OS 隔离器或真实 UI。审批服务抛错或返回非预期结果时，实际执行仍被阻止，但审计可能缺少终态审批结果记录（已知残余缺口）。老宿主若没有所需钩子无法强制执行。详见[安全契约](./security-contract.md)。

### 恢复检查点、显式恢复与围栏

- `team.json` 始终是唯一权威。派生的 `<stateDir>/<teamId>/recovery-checkpoint.json` 是带 SHA-256 校验的紧凑元数据投影（辈分、任务前沿、成员状态、邮箱账本摘要、事件游标），不含提示词、指令、输出、证据、凭据、运行时恢复状态、幂等请求体或围栏令牌。`team.json` 不依赖边车即可读取；损坏/不兼容/不匹配的边车被隔离保留（最多 2 个），团队状态不受影响。
- 正常写入先原子提交 `team.json`，之后才尽力写边车；显式恢复在锁内核对边车并重建过期/缺失的投影。崩溃可能让边车暂时显示陈旧，下一次成功写入或显式恢复会核对；从不根据边车回滚或重建团队，也没有自动恢复或新的检查点 HTTP 端点。恢复是可读性或元数据完整性辅助，不是分布式事务。
- 显式恢复会为符合条件的开放成员 attempt 重新武装：保留原 `attempt_id`，分配新纪元和随机 32 字符围栏令牌（只存在于 `team.json` 的运行时控制区）。随后成员的 `agent_teams_update_task` 与 `agent_teams_send_message` 若带围栏源任务，必须同时给出匹配令牌；缺失、伪造或已被取代的令牌被拒绝。恢复提示会提醒：之前的在途副作用可能已经生效，在安全边界先检查再重做；插件无法撤销外部副作用。
- 同一报告幂等重放（相同内容与当前持有任务/attempt）返回原消息 id 并标记重复，不重复入邮箱或唤醒；相同来源 id 但内容被修改视为新消息。这是至少一次语义与有限去重，不是通用恰好一次。
- 已知边界：人为构造的畸形状态（同一成员同时有两个 `in_progress` 任务）只会为第一个任务建立围栏，正常调度器不会产生该状态；真实 OS 崩溃/断电/宿主完整对话恢复未做端到端证明，宿主会话句柄、历史与工具效果去重不在本插件保证内。详见[恢复契约](./recovery-contract.md)。

### v0.3 运维界面与验证证据

- 团队面板新增“资源预算、工作树与安全审计”视图：预算/用量与估算成本、工作树列表及检查点/计划集成/确认集成/清理/恢复、安全模式与宿主沙箱报告、审计事件。集成确认框展示目标分支、将更新的引用以及“不推送、不改变主检出”的边界；数据陈旧、禁用和错误状态都有明确提示。
- 三个浏览器夹具报告（`docs/agent-controls-verification/` 76 项、`docs/template-studio-verification/` 171 项、`docs/operations-verification/` 574 项断言）均在系统 Chrome 无头模式中用构建后的客户端模块、宿主桩和假后端/假 API 运行并截图（含 EN/ZH 与 390px 移动端）；它们不是已安装桌面 DSH、真实模型、真实 Git 集成或宿主审批对话框的端到端测试。另一次独立验证把修复后的 rc.2 归档装入隔离的真实 DSH `0.4.1-alpha.1` profile，在已认证的系统 Chrome 中实际操作随包模板界面（CRUD、刷新持久化、使用草案、保存快照、审批与守卫、390px 布局）；这是 Chrome 对接真实宿主，不是 Electron 像素验收，且没有真实模型回合。AI 保存→列出→读取→创建流程使用真实 harness 工具与模拟 LLM 适配器。配置后的预算停滞、受守卫 Git 集成与加固审批对话框流程未在最终宿主上交互重跑。
- 本地与独立验证、构建、真实宿主走查及最终包校验和见[验证指南](./verification-guide.md)与 [v0.3 验证证据](./v0.3-verification-evidence.md)。`pnpm verify` 已包含 `pnpm verify:v03` 与 `pnpm verify:v04`。v0.3.0 作为历史实验性 fork 构建从用户 fork 的 GitHub Release 以经校验的 `.tgz` 加 `.sha256` 分发；Fork CI 只构建、测试并上传 workflow artifact，不发布到 npm，也不自动创建 GitHub Release。版本未发布到 npm。当前 v0.4.0 为未发布候选，见下一小节与 [v0.4 验证证据](./v0.4-verification-evidence.md)。
### v0.4.2 发布候选：功能、状态写一致性、锁竞争处理、安全边界与运维入口

所有 v0.4 功能为可选或增量能力，v0.2/v0.3 默认行为保持不变；在本机仍属实验性。精确字段、上限与错误以契约文档为准，[v0.4.2 验证证据](./v0.4.2-verification-evidence.md)记录本地候选门禁、归档审计及尚待完成的独立复核，并区分[已拒绝的 v0.4.1 候选历史记录](./v0.4.1-verification-evidence.md)和[历史 v0.4.0 最终归档的独立安装包基线](./v0.4-verification-evidence.md)。后两者不是 v0.4.2 归档的独立复核；合成/桩宿主检查与真实打包 Desktop 的边界见下。
- **团队状态写入降级时的一致性（v0.4.1 修复，v0.4.2 保留）。** Windows 上原子替换失败时，持久化可能退化为原地直接写；合作读取者此前可能在该窗口读到全零或截断状态。`team.json` 读写代码位于团队状态所在目录。写者退化到直接写前，在进程内登记写围栏，并在同一目录尽力创建 `.degraded-write-*.fence` 标记，直到直接写完成或异常清理；其他线程或进程的合作读取者据此等待。异步与同步读取在解析失败时检查围栏：若围栏活跃，则在约 2 秒有界预算内重试；若没有围栏，仅为围栏交接竞态额外重读两次（每次间隔约 10 毫秒），然后返回原始错误。真正的损坏或全零不会因重试而被当作新状态；预算耗尽的写入仍失败关闭并给出原始读取错误。团队逻辑、状态格式、默认配置和成功路径不变；这不是通用事务或分布式锁。新增的 `state-write-consistency` 套件用注入的权限或写入失败与 worker 线程模拟停滞、崩溃遗留标记、真实损坏和提交失败，不等于真实断电或真实多主机试验。
- **共享锁文件的瞬时竞争处理（v0.4.2）。** 用量预算账本、trace 存储、团队洞察、团队模板库及仓库工作树锁使用共享辅助模块 `src/file-lock.ts`。锁文件创建、令牌核对后的释放、陈旧锁元数据操作与清理，只在既有有界超时或尝试预算内重试可识别的瞬时竞争码 `EPERM`、`EACCES`、`EBUSY`、`EAGAIN`、`EWOULDBLOCK`；其他错误立即失败，耗尽重抛最后一次原始错误，绝不把失败报告为已获取、释放或回收。释放前核对拥有者令牌，文件缺失与属于他人或不可读的情形区分处理，绝不删除他人的锁。陈旧锁先原子改名为唯一墓碑文件，再重新 stat 核实；若原持有者续租则以排他 link 或排他 copy 回退恢复，若新外来持有者已获胜则不覆盖不删除；恢复或清理失败如实报错。这些仍是面向合作的本机进程的建议性文件系统锁，不约束任意写者、不跨主机协调、不绕过持续 ACL 或杀毒软件拒绝；超时、格式、公开 API 与正常默认值不变。新增 `scripts/lock-contention.test.mjs` 的 18 个真实存储案例通过注入 Node 文件系统故障覆盖获取、释放、陈旧回收、续租边界、永久拒绝与不完整令牌清理，不等于复现每一种 Windows ACL、过滤驱动或杀毒软件时序。

- **Trace、用量账本与可观测性视图。** 配置 `observability.traces` / `observability.budgets` 才启用持久元数据 trace 与已提交用量记账；没有 `observability` 块时关闭，旧行为不变。认证 owner 路由 `GET /plugins/dsh-agent-teams/observability`（`view=overview|status|traces|budget`、过滤、游标）与 `/observability/export` 提供脱敏元数据与规范导出。Trace 不记录提示词、消息、输出、工具参数或请求头，也未加密。账本区分字符估算与主机会话报告的已提交实际用量；金额只是显式费率估算，绝不是账单。治理是消费后轮询评估，不是请求前硬拦截。回放只消费导出事件、离线进行，摘要证明包完整性而非签名者真实性。见 [trace 契约](./trace-contract.md)、[用量预算契约](./usage-budget-contract.md)与[可观测性契约](./observability-contract.md)。
- **沙箱边界、审计校验、审批预览、网络策略与密钥引用。** 加固模式可请求宿主 OS 隔离器；适配器失败关闭，绝不静默退回非隔离执行。本机真实 Windows 适配器报告 `windows-acl`，最多提供部分文件写入/删除隔离；宿主缺少 `koffi`，实际受限执行未验证。进程内钩子不隔离网络、进程或凭据。`GET /plugins/dsh-agent-teams/security` 新增 `hardening`、`network`、`secrets`；`GET .../security/audit/verify` 校验哈希链（仅 `empty`/`legacy`/`intact` 时 `ok:true`；发现篡改仍 HTTP 200 但 `ok:false`）。这是可发现篡改，不是 WORM：同时一致重写全部链段与本地锚点不可发现。审批预览会脱敏且仅作建议，绝不自动批准。网络策略对宿主内联网络分类调用的 URL 提取是启发式，不是防火墙。密钥引用/租约 API 仅存元数据，绝不保存明文值，也没有 HTTP 路由。见[安全契约](./security-contract.md)。
- **控制中心、回退策略与团队洞察。** owner 专用 `/plugins/dsh-agent-teams/control-center` 路由与 captain 专属 `agent_teams_control_center` 工具提供 DAG 快照、有界线程、仅在暂停/部分状态可提交并在显式恢复时应用的指令修订，以及按需派生通知（无后台推送/轮询）。`/control-center/fallback` 允许所有者读取并以 CAS 修改每成员最多八条 `{provider, model}` 的有序 `fallbackChain`，每条由宿主校验；在线编辑只影响后续回合。有序多跳切换已在进程内用原生模型失败路径与每回合锁存边界验证；真实供应商故障转移与计费未执行。`/plugins/dsh-agent-teams/insights` 从快照、trace 与经验证用量报告生成只读建议；只有显式 `snapshot` 动作才写入最新带校验报告。建议始终需要人工复核，绝不自动施加；费用是显式费率估算而非账单，模板/角色/模型队列相互重叠不可相加。见[控制中心契约](./control-center-contract.md)与[洞察契约](./insights-contract.md)。
- **运维中心：Git 队列、证明/审批、审计与回滚。** 启用 `worktrees.enabled` 后，`GET|POST /plugins/dsh-agent-teams/integration-queue` 可入队成员工作树候选，在一次性候选中运行配置检查生成证明，并仅在显式审批绑定证明和快进检查通过后集成到当前检出主分支。绝不自动批准；本地 PR 草稿 `networkCreated:false`，不推送、不创建远程 PR。`GET|POST /plugins/dsh-agent-teams/recovery` 每次只读一个范围（主工作区或精确且已绑定就绪的 `worktreeId`）；`POST` 的 `action:"rollback"` 必须提供字面量 `true` 或 `"ROLLBACK_FILE_EFFECTS"` 确认、1–64 个回执 id 与可选 `force`。只为受管 `write`/`edit`/`apply_patch` 的常规文件记录预映像。回滚必须显式触发、绝不自动，只恢复文件字节；不能撤销 shell/网络/MCP/未知工具或非文件副作用，不改写 Git 或任务；个别回执独立处理，拒绝时可能已有部分恢复。运维中心也展示只读 `/insights`。见[集成工作流契约](./integration-workflow-contract.md)、[恢复集成契约](./recovery-integration-contract.md)、[副作用日志契约](./recovery-side-effects-contract.md)与[运行时路由契约](./v04-runtime-integration-routes-contract.md)。
- **诚实证据边界与证据层。** v0.4.2 保留 v0.4.0 的七类能力、v0.4.1 的团队状态写入降级一致性，并新增锁文件瞬时竞争的有界处理。v0.4.1 的本地验证与独立复核仅为历史记录，不是发布通过：其候选提交的托管 CI 分裂，[main 运行 53050458780](https://github.com/trung1560x2/dsh-agent-teams/actions/runs/53050458780) 四作业全绿，而 [fix 运行 53050433428](https://github.com/trung1560x2/dsh-agent-teams/actions/runs/53050433428) 的 Windows 显式 v04 步骤在真实多进程账本测试报 `EPERM`（详见[历史 v0.4.1 验证记录](./v0.4.1-verification-evidence.md)）；该候选被拒，其归档禁止安装或发布。v0.4.2 的新锁修复目前由真实存储的注入式 Node 文件系统故障测试、本地构建/类型检查/专项与全量本地校验证明，不声称复现每一种 Windows ACL、过滤驱动或杀毒软件时序，也不把本地结果当作托管通过或最终 v0.4.2 归档的独立复核。以下是沿用的 v0.4.0 功能基线，不能当作 v0.4.2 归档已独立验收：t32 曾把 v0.4.0 的最终归档离线安装到全新一次性 profile，在实际打包 Desktop（运行时 `0.4.1-alpha.1`，Windows 10.0.26300）上以 47/47 通过（76.93 秒，`realProviderUsed:false`，确定性回环模型桩），观察到控制中心、默认关闭的可观测性、禁用队列的运维中心、审计、恢复回执与回退就绪视图以及真实保存模板和 Use draft。没有调用付费供应商或实时模型，没有实际计费；默认关闭的 trace/预算/队列/回退保存与实时切换、GUI 回滚对话框点击、绑定工作树回滚、OS ACL 与真实受限执行未在该 Desktop 验收。较早 t25 安装的是较早版本清单/对应修复服务端构建的 43/43 团队流程与主工作区回滚证据，t30 的 22/22 是修复模板草案的打包 Desktop 编译客户端回归；t29 的真实 Electron 44.11.5 / Lexical 探针以 11/11 验证一次性 profile 中原始 142 字符草案被模板替换为 13 段、779 字符且跨多次延时持久化、未发送；这些探针都不是最终 v0.4.2 重新打包归档的安装。其余 API/运行时证据来自合成或 headless mock-host，不是实时 Desktop。本机锁只协调合作进程；审计可发现篡改但非 WORM；日志预映像未加密；密钥租约仅元数据。

- 具体操作的界面入口见上文的团队面板、资源预算/工作树/安全审计、可观测性、控制中心与运维中心说明；所有新路由都复用宿主 owner/session 认证且返回 `cache-control: no-store`。历史独立验收在真实安装包 Desktop 中实际观察了新面板与团队流程；这不等于每个新面板、每个状态分支都做过像素/交互验收，也不代替对 v0.4.2 新归档的独立验证。

## 使用协议

插件提示段会指导模型按两阶段协议执行：继续已有团队，按需通过 `agent_teams_status` 确认状态 → 无团队时创建 staged 团队 → 写入可编辑成员占位 → 拆任务并声明依赖 → 等待用户审查 → **Approve & Run** 后原子创建成员并启动调度 → 队长监控/引导 → 汇报后 `agent_teams_delete`。staged 阶段没有子会话、不会领取任务。只有用户明确要求跳过审查时才使用 `approval: automatic`。成员之间可以直接互发消息，无需队长中转。驻留成员在中断或正常结束一轮后若仍持有 `claimed/in_progress` 任务，该 attempt 会停驻；只有显式重试/转派/接管才会撤销它。本进程已经观察过的停驻 attempt 在 Harness 回收其 AgentHandle 后仍保持原 attempt，Captain 轮询 `agent_teams_status` 不会因此重铸。只有冷启动或从未被本进程观察过的开放任务，才会自动恢复一次；恢复投递失败会回到原来的 capability，而不会变成可无限重派的 `pending`。

## 命名多角色 profiles

在 profile 的 `cordis.patch.yml` 中配置 `profiles`。每个模板都会定义成员阵容；`taskPlanning: captain` 只提供阵容与门禁，由 Captain 根据目标动态建任务图；省略该字段或设为 `seed` 时，仍会展开固定任务种子。例如：

```yaml
profiles:
  demo-delivery:
    description: 交付一个小功能
    protocol: 先讨论需求，再实现、审查、测试和发布准备；未经确认不得部署。
    members:
      - name: analyst
        model: gpt-5.6-sol
        role: 分析需求
      - name: implementer
        model: gpt-5.6-terra
        role: 实现方案
    tasks:
      - id: requirements
        subject: 需求讨论
        assignee: analyst
      - id: implementation
        subject: 实现方案
        assignee: implementer
        dependencies: [requirements]
```

通过 `/agent-teams --profile demo-delivery 实现这个功能` 显式点名模板；不要使用首 token 隐式 profile。seed 模式提供模板任务，captain 模式只提供阵容与约束，由 Captain 在 staged 阶段设计 DAG。面板允许编辑成员 provider/model/reasoning/角色提示词和任务负责人/依赖，批准前不会创建成员或派工。依赖 output 会传给下游；failed 的审查/测试不会解锁后续，自动 repair/review 不依赖 failed review。`memberProvider` 是 spawn/fork 后端，不是模型 provider。

## Captain 动态规划与停止整队

推荐的 profile 配置只提供成员阵容、模型路由和交付门禁，不预先规定用户目标的完整 DAG：

```yaml
profiles:
  software-delivery:
    taskPlanning: captain
    protocol: |
      用户只提供目标和约束。由 Captain 决定是否拆分、如何设置依赖、哪些工作可以并行。
      不要询问用户是否拆分、合并、串行或并行。
    members:
      - name: requirements-analyst
        provider: openai
        model: gpt-5.6-sol
        role: 分析需求和验收标准
```

`taskPlanning: captain` 时 profile 不再假设项目目录、包管理器或固定质量图；Captain 根据真实目标和 workspace 设计 DAG。若用户明确要求质量门禁，再创建带合同的 requirements → implementation → verification → review → integration 任务，并从真实项目推导 `inScope` 与 `verify`。`taskPlanning: seed` 保留固定 seed task 工作流。

执行前计划审查直接读取 Harness 的模型目录：成员模型和推理等级使用与主输入区一致的 Provider/模型元数据，不再要求手写路由。「返回对话修改」会把 staged 草案标记为等待反馈，取消尚未结束的规划轮次，并由插件上下文要求 Captain 只追问一次修改方向；用户回复后，Captain 必须通过一次 `agent_teams_edit_plan` 原子更新同一份草案，不能另建团队。「放弃本次计划」需要二次确认，随后归档草案、取消当前轮次，并保留禁止自动重建的模型上下文；仅「确认并启动团队」会创建成员和调度任务，且不再增加一次无意义的启动确认。

长任务运行期间，具体团队标题右侧会显示停止按钮。点击后需在确认框中再次确认，才会取消 Captain 当前回合、中断全部成员、取消未完成任务并停止后续调度；入口不再占用聊天输入区域。停止不会删除团队，之后的新用户消息可显式要求 `agent_teams_resume`。取消/失败任务在归档中保持原终态。

## 已知限制

- 调度是事件驱动而非常驻轮询；队长离线时无法冷恢复成员，任务和消息保留在磁盘，待队长恢复或调用状态工具后继续投递。
- 一个队长同时只能带一个团队（与 Claude Code AgentTeams 一致）。
- 成员 persona 替换部署默认 persona；未匹配内置角色预设且未设置 `tool_policy` 的成员保持原有完整工具集（bash/fs/web 等）。内置 `reviewer` / `tester` / `coder` 只是模型可见的工具过滤，不是 OS 沙箱；`tester` 的原生 shell 仍可间接写文件或访问网络，详见上文的安全边界。
- 团队状态为文件级持久化，多进程同时操作同一团队不保证一致（同一 dsh 进程内已用锁串行化）。v0.4.1 为 Windows 原子替换退化为直接原地写入的窗口增加有界读取重试、进程内写围栏与尽力而为的同目录标记，v0.4.2 保留该机制；它不把多进程或跨主机并发写变成受支持的使用方式。v0.4.2 对锁文件瞬时竞争的重试是有界的，只针对合作的本机存储调用方与可识别的错误码，不能解决持续权限拒绝或替代宿主机文件系统的原子性保证。详见本节可靠性说明。
- 活动面板读磁盘真相，与会话日志事件流相互独立：切换/重启后先对当前会话做一次冷发现；仅在发现活动团队或存在对话流卡片需求时保持 1s 轮询，普通会话不会常驻扫描。
- 主聊天窗的官方 Stop 只取消队长当前轮次；活动面板中具体团队的「停止团队」会在二次确认后同时取消 Captain 当前回合和全部 continuable 成员，并冻结后续调度。输入框仍可在停止完成后发送新的恢复指令。
- 右上角浮层挂载到 DeepSeek Harness `0.1.0-rc.8` 的 `shell.overlay`；宽屏停靠态让主对话列按面板实际宽度礼让空间，浮动态保持非模态覆盖，窄屏退回安全内边距 overlay 并关闭拖拽/缩放，左侧导航保持不动。
- `/agent-teams` 在 slash 菜单中的描述和输入 hint 来自 Host `CommandDefinition`；当前官方命令协议没有 locale namespace 字段，因此仍保留稳定的英文元数据。插件不会用 DOM 替换去伪造这一层翻译；待 Host 提供正式接口后再接入。
- 成员（模型）不总是严格走工具"仪式"（如完成时不调 `agent_teams_update_task`）——面板如实反映磁盘真相，队长以 `agent_teams_status`/文件为准汇总。
- **v0.3 仍属实验性，且只在部分宿主/平台上验证。** 资源治理运行时、工作树与真实宿主安全探针只在本机 Windows + Node 24 + Git 2.54 上运行；真实宿主探针挂载解包的 DSH `0.4.1-alpha.1` 工具服务并使用进程内审批/沙箱桩，没有端到端覆盖已安装桌面的真实审批对话框、“永不询问”持久化、真实 OS 沙箱隔离器或长时间运行的真实模型会话。工作树不是沙箱；宿主沙箱仅限文件系统。
- **v0.3 的可靠性与安全保证有明确边界。** 控制回执每队只保留最新 100 条，被淘汰后的极晚重放可能再次执行；损坏回执返回错误。审批服务抛错或返回非预期结果时执行仍被阻止，但审计可能缺少终态审批结果；脱敏是尽力而为，审计有界且丢失旧段。模板快照的模式脱敏不是完整密钥扫描，直接保存的模板不脱敏；审计与恢复边车都不是密钥保管库、签名或访问控制。
- **恢复不等于恰好一次。** 围栏只保护经显式恢复重新武装的开放 attempt 写回；同一成员有两个 `in_progress` 任务的畸形状态只会为第一个任务加围栏（正常调度器不会产生）。`team.json` 与边车之间崩溃可能使边车暂时陈旧；外部工具副作用永远无法由插件撤销。
- **界面证据分层，且没有 Electron 像素验收。** 签入的 v0.3 浏览器夹具报告使用构建后的客户端模块对模拟宿主与假 API 运行。独立验证另外在隔离的真实 DSH profile 上用已认证的系统 Chrome 操作随包模板界面，并检查 390px 页面与对话框无水平溢出；该 GUI 走查止于暂存草案，没有真实模型回合。真实宿主安全探针、浏览器夹具与这次 GUI 走查是彼此独立的证据。
- **v0.4.2 仍是发布候选与实验性增量。** v0.4.2 保留 v0.4.0 功能与 v0.4.1 团队状态写一致性修复，并把账本、trace、洞察、模板及仓库锁的竞争处理集中到有界的共享辅助层；不改宿主沙箱、网络、计费、回退或回滚语义。v0.4.1 候选未发布：本地门禁和独立复核通过，但托管 CI 的 main 全部成功而 fix 的 Windows 显式 v04 在真实多进程锁创建时报 `EPERM`，因此被拒并由 v0.4.2 取代；本地绿色或单一分支成功不能掩盖该失败。Windows 状态写进程内围栏只覆盖合作读写者；若目录权限阻止创建标记，尽力而为的跨进程标记可能缺席，但崩溃/权限失败不能伪造成功；超过约 2 秒预算仍被撕裂或停滞的写入失败关闭并返回原始读取错误，真实断电、磁盘固件或非合作进程直接改文件不在证明范围。锁竞争辅助仅重试可识别的瞬时错误且受既有预算约束，耗尽原样报错，非竞争错误快速失败；它不绕过 ACL 或杀毒软件持续拒绝，不保证每个 Windows 主机时序均被注入测试覆盖，也不约束不合作写者或跨主机写者。OS ACL 适配在本机报告仅部分文件边界，宿主缺少 `koffi` 使实际受限执行失败关闭而未证明；进程内钩子不隔离网络、进程或凭据。trace/日志/预映像未加密，审计链可发现篡改但非 WORM；恢复仅还原观察到的受管常规文件效果，可能部分完成且不撤销 Git/任务/外部副作用；回退多跳与计费仅为进程内合成验证，未调用真实付费供应商；洞察是建议性估算。历史 v0.4.0 的 t32 最终归档 Desktop 47/47（`realProviderUsed:false`）与 t29/t30 模板草案探针是 v0.4.0 基线证据；v0.4.2 新归档尚未完成独立复核，候选是否发布由后续独立验证与发布门禁决定。

## 验证

- 离线与生命周期：`pnpm build && pnpm typecheck && pnpm verify`。除基础检查外，还包含 8 成员、31 节点多层 DAG（运行中扩展至 38 任务）的故障矩阵：并发接管/移除、50 次迟到写入、4 个开放任务冷重启、7 路认领竞争、40 次终态覆盖、42 条消息突发和最终归档；组合验证 `dsh --profile agent-teams-check --dump-config`
- 真实 e2e：`dsh plugin --profile headless add <path>` 后 `dsh --profile headless "用 AgentTeams …"`，核对 `.agent-teams/` 状态文件与会话日志事件流
- GUI：独立实例 + ego-browser（详见 `verification-guide.md`）
- v0.3 本地套件：`pnpm verify:v03` 运行安全策略、恢复检查点与真实 Cordis ToolRuntime 恢复工具桥、模板库、按成员控制及集成、资源治理器、工作树隔离、运行时运维和三个界面渲染测试；`pnpm verify` 与覆盖率门禁都会执行它们。具体通过数量、耗时与构建/打包校验和由每次发布前实际运行记录在 [v0.3 验证证据](./v0.3-verification-evidence.md)。
- v0.4 本地套件：`pnpm verify:v04` 显式运行随包的 20 个 v0.4 套件（**273 个测试**），涵盖控制中心运行时/界面与回退策略 API/界面、运维/审计/洞察路由、Git 集成队列、运行时与界面的可观测性、运维中心界面、恢复集成、安全加固、副作用日志、团队洞察、trace 存储、用量预算账本、共享锁文件竞争（`lock-contention`）、退化状态写一致性、Desktop 模板草案回归及 Desktop 测试夹具/实时守卫；`pnpm verify` 已串入此步骤，随后检查 `verify:git-artifact`。v0.4.2 候选 t39 的定向 `pnpm verify:v04` 实测 273/273（54,336.8488 毫秒）；新增 `scripts/lock-contention.test.mjs` 单跑 18/18（7,345.5473 毫秒）；完整 `pnpm verify` 退出 0，实测从启动到日志关闭 268.2 秒：992 个测试中 988 通过、0 失败、0 取消、4 个既有的受平台条件限制 POSIX 权限探针跳过。`verify:v03` 191/191（164.98 秒）、`verify:v04` 273/273（54.28 秒），`verify:release` 7/7、`verify:readme` 11/11、`verify:plugin-meta` 3/3、类型检查/构建与最终 Git 制品检查另行记录为通过。完整日志位置、归档摘要与边界见 [v0.4.2 验证证据](./v0.4.2-verification-evidence.md)；历史 v0.4.1 候选 t35 的本地成功记录保留在[其历史证据](./v0.4.1-verification-evidence.md)，不能据此发布。浏览器报告、t29 真实 Electron 模板草案探针、t30/t32 打包 Desktop 证据与实时守卫属于独立的 v0.4.0 基线层，不由普通门禁重新生成，也不能替代 v0.4.2 归档尚待完成的独立复核。
- v0.3 真实宿主安全探针（需显式提供解包的宿主包路径）：`DSH_HOST_PACKAGES=<解包的 DSH node_modules/@deepseek-ai> node scripts/probe-real-host-security.mjs`，用于验证真实工具服务接缝的失败关闭与审计；审批/沙箱服务是进程内桩，不是真实对话框或隔离器。
