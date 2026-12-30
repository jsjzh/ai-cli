# Changelog

## [1.2.26] - 2026-12-30

### BUG 修复

- **aw watchdog 通知**: watchdog 系统通知改由 `~/.aw/aw.app`（首次通知时用 `osacompile` 生成，`CFBundleIdentifier=com.wireless.aw-notify`，通知中心显示为 **aw**）发送，不再被 macOS 归属到「脚本编辑器」；首次使用请求一次“允许通知”，点击通知聚焦 iTerm2；applet 构建或调用失败时回退原 `osascript display notification`

### 文档

- README 补充 watchdog 通知身份与点击行为说明

## [1.2.25] - 2026-12-28

### 功能补全

- **aw task new 版本提示**: 版本号输入框括号里展示该项目最近 3 个版本（按任务创建时间倒序，如 `版本号（最近：1.2.2 / 1.2.1 / 1.2.0）`），没有历史任务时回退为 `版本号（如 1.2.1 或 1.2.1-0）`

## [1.2.24] - 2026-12-28

### 功能补全

- **aw 共享仓库**: `project add` 只拦截同一项目内的重复仓库路径，允许同一仓库登记到多个项目（跨项目登记时提示已有归属）；`task new` / `task add` 的任务分支从 `aw-version/<version>` 改为 `aw-version/<projectId>/<version>`，避免同一仓库在多个项目间共用分支名；旧任务继续按 `repoPlans[].branch` 里记录的原分支执行 `task done` / `task open` / `doctor`

### 文档

- README 同步 `project add` 跨项目登记说明与 `aw-version/<projectId>/<version>` 分支约定

## [1.2.23] - 2026-12-28

### 功能补全

- **aw task dispatch**: 新增 `cli aw task dispatch <project>/<version> <repoId> --brief <path> [--wait] [--timeout] [--json]`：校验任务/仓库/brief → 复制 `brief.md` 到 `/tmp/<project>-handoff/<version>/<主题>/<repoId>/`（目录 700，创建空 `report.md`，不覆盖已有回执、不复制内部 README）→ 等子 Agent 安全空闲后发送派发 prompt → 确认 rollout 出现新轮次 → 记录 `registry.agents[].dispatch` 并追加派发回执
- **aw message send**: 新增 `cli aw message send <agentId> (--text <内容> | --file <路径>) [--wait] [--timeout] [--json]`：忙时默认返回 `busy`，`--wait` 等安全空闲；发送后必须确认 rollout `turnId` 变化或 `lastTaskStartedTs` 增大才返回 `sent`（否则 `unconfirmed` / `send_failed` / `wait_timeout`）
- **aw 子 Agent 自动预热**: `task new` / `task open`（新会话）/ `task add`（新增仓库）拉起新空白子 Agent 后串行发送只读预热消息（读本仓库 `AGENTS.md`、版本目录 `AGENTS.md` 与 `README.md`，不开始实现），状态写入 `warmup`（`pending` / `accepted` / `ready` / `failed`）；失败只告警不阻断；恢复已有 thread 的会话不重复预热；`task open --new` 清掉旧的预热/下发记录
- **aw 主 Agent kickoff**: `task new` 与 `task open`（主 Agent 新会话）改为用 `sendAgentMessage` 下发版本目标（等 TUI 输入框就绪 + 确认新轮次），并在 prompt 中引导用 `task dispatch` 下发、`task wait` 阻塞等待
- **aw task wait 对齐 dispatch**: `task wait` 只等待已 `task dispatch` 的子 Agent；有 `warmup` 无 `dispatch` 进入 `notDispatched` 不阻断等待；`--require-all` 时存在未 dispatch 立即 `attention`（退出码 1）；全部未 dispatch 返回 `not_dispatched`（退出码 0）；`--json` 的进度/补绑提示与每 30s 心跳写 stderr，stdout 只输出最终结果对象
- **aw phase / status / task list**: 新增 `deriveAgentPhase`（`warming` / `not_dispatched` / `working` / `completed` / `attention`），`task list` / `status` / `task wait` 的 `--json` 输出 `phase` / `warmup` / `dispatch`（顶层新增 `watchdogLoaded`），人类表格增加阶段/预热/下发列；没有 `warmup` / `dispatch` 的旧记录保持旧语义
- **aw task done 清理 handoff**: 成功收尾后清理 `/tmp/<project>-handoff/<version>/`（含空父目录），失败路径保留现场；清理失败只告警，不改变返回值结构

### 架构优化

- **aw 通讯层**: 新增 `src/utils/aw/communication.ts`（发送 + rollout 确认 + 自动补绑）、`handoff.ts`（/tmp handoff 目录）、`phase.ts`（阶段推导）、`warmup.ts`（预热），`task new` / `task open` / `task add` 不再直接操作屏幕/发送文本
- **aw 模板引导**: `bootstrapVersionDir` 注入的引导改为围绕自动预热/自动绑定、`task dispatch` 下发、`task wait` 只等已下发工作、`message send` 发消息；旧引导行就地替换，不再重复注入
- **aw 参数解析**: `parseArgs` 的布尔 flag 新增 `wait` / `require-all`

### 文档

- README 新增 `task dispatch` / `message send` 命令说明、`task wait --require-all` 与 `not_dispatched` 语义、预热与 handoff 约定、`phase` / `warmup` / `dispatch` JSON 字段说明

## [1.2.22] - 2026-12-24

### 功能补全

- **aw task add 推送新分支**: 与 `task new` 对齐，追加仓库前询问「是否把新分支推送到远端？」（默认是），workspace 写入成功后、追加分屏前逐仓库执行 `pushBranch`（设置 upstream），失败只告警不阻断；`task done` 的远端 `aw-version/<version>` 分支保持保留不删除（文档同步注明）

## [1.2.21] - 2026-12-24

### 功能补全

- **aw task new 推送新分支**: 创建 worktree 前新增确认「是否把新分支推送到远端？」（默认是），确认后对每个仓库执行 `git push --set-upstream <remote> refs/heads/<branch>:refs/heads/<branch>`，使任务分支有 upstream；推送在 worktree / 版本文档 / 项目记录写入成功后、拉起分屏前执行，单个仓库推送失败仅告警不阻断任务创建；`pushBranch` 失败文案改为通用的「推送分支 … 失败」

## [1.2.20] - 2026-12-24

### 功能补全

- **aw task new 自动下发**: 拉起主 Agent 分屏后轮询 runtime 屏幕（Codex / Qoder CN 各自识别），等 TUI 进入空闲输入状态（最多 25 秒）后自动把版本目标作为第一条消息发给主 Agent：说明版本目标、要求先读当前目录 AGENTS.md / README.md、用 `cli aw task list --json` 查看会话、派发子 Agent 后用 `cli aw task wait <project>/<version> --json` 阻塞等待；超时未就绪则提示手动输入，不再出现「启动成功但对话是空的」

### BUG 修复

- **aw worktree**: 删除 worktree 后清理 `aw-worktrees/<project>/<version>` 残留空目录（只清 `aw-worktrees` 内的空目录，保留根目录）
- **aw 模板 / 文档**: iTerm2 文本发送规范与模板改为 Codex / Qoder CN 通用表述，不再写死 Codex；内置项目模板补齐 `--json` 优先、`task wait` 阻塞等待、自动绑定与 workspace 收尾提交说明

## [1.2.19] - 2026-12-24

### 功能补全

- **aw runtime · qodercn**: 接入 Qoder CN CLI runtime（`qodercn` / `qoderclicn`）：新会话 `qodercn --permission-mode bypass_permissions`，恢复会话 `qodercn --resume <sessionId> --permission-mode bypass_permissions`（`bypass_permissions` 为全权限模式）；仅在本机可执行（PATH 或 `~/.qoder-cn/entry/qodercn`、`~/.local/bin/qoderclicn`）时出现在 runtime 选择菜单
- **aw qoder 会话识别**: 按 cwd 从 `~/.qoder-cn/projects/<encoded-cwd>/<sessionId>/state.json`（启动即写入）或 transcript 的 `workspace-directories` 反查会话并自动补绑，支持 `QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR`；`QODER_SESSION_ID` 仅作手动兜底；版本 AGENTS.md 写入 `qodercn session: <id>`
- **aw qoder 巡检**: 进程识别（`--resume` / `-r` / `--session-id` 或 TTY，排除 Qoder IDE 与 crashpad）；transcript 解析（`origin.kind === "human"` 才算 prompt、忽略 `tool_result`、`end_turn` 才完成、`tool_use` 视为进行中、synthetic API error 与 `[API Error: ...]` 识别 429）；屏幕识别 `Generating...` / `Thinking...` / `esc to cancel` / 输入框占位符 / `>` 与 `*` 输入框；429 超过 `maxAbortAgeSeconds` 后转为 `aborted_other`

### 文档

- README 补充 Qoder CN runtime 的启动命令、会话落盘结构与 429 判定口径；`task list` / `status` 未绑定文案改为 runtime 通用的「待绑定」；`doctor` 对已登记 runtime 找不到可执行命令给出告警

## [1.2.18] - 2026-12-24

### 架构优化

- **aw runtime**: 新增 Agent runtime 适配层 `src/utils/aw/runtimes.ts`：启动/恢复命令、进程识别、会话识别与自动补绑、巡检与完成判断、续跑 prompt、429 发送、会话证据检查收拢到 `RuntimeAdapter` 注册表；公共层继续负责 iTerm 分屏、worktree、registry、合并清理与状态聚合。第一阶段仅注册 `codex`，不改动 macOS / iTerm2 / worktree / 任务编排
- **aw task runtime**: `TaskRecord` 新增 `mainRuntime` / `subRuntime`，`RepoPlan` / `AgentRecord` / `PaneRecord` 新增 `runtime`；`task new` 选择主 / 子 Agent 默认 runtime 并支持逐仓库覆盖（只有一个可用 runtime 时不询问），`task add` 继承任务子 Agent runtime 并支持新仓库覆盖，`task open` 只恢复已保存 runtime、不重新询问；旧数据缺 runtime 一律按 `codex`
- **aw 启动与等待**: 启动命令导出 `AW_AGENT_ID`，`task wait` 优先按它识别主 Agent（兼容各 runtime 会话环境变量与 cwd）；runtime 自带 429 重试时 watchdog 跳过（`runtime_handles_retries`）；未注册 runtime 巡检返回 `unknown`、`doctor` 报 `agent_runtime` 错误
- **aw agents.md**: `## 项目` 会话字段支持 `<runtime> session`（Codex 兼容旧 `codex cli session`）；`status` / `task list` / JSON 输出补充 `runtime` 字段；模板与帮助文本改为 runtime 通用表述

### 文档

- README、aw 帮助文本与版本模板同步 runtime 抽象说明

## [1.2.17] - 2026-12-24

### BUG 修复

- **aw iTerm**: 修复向 Codex TUI 发送任务文本时只填输入框、不提交的问题：先 `write text "..."` 写入内容，`delay 0.3` 后单独发送 `write text "" newline yes` 回车；`write text "..." newline yes` 的尾随换行会被 bracketed paste 当作粘贴内容，无法触发提交。同步更新 README 与版本模板的 iTerm2 协作规范

## [1.2.16] - 2026-12-24

### 功能补全

- **aw task done**: 任务收尾后自动把 workspace 文档提交到本地 git：范围限定 `projects/<project>/` 与 `.aw/projects/<project>.json`，只本地提交、不 push；workspace 不是 git 仓库或无改动时跳过，提交失败只告警。提交信息 `chore(aw): 完成 <project>/<version>`。

## [1.2.15] - 2026-12-24

### 功能补全

- **aw --json**: 只读命令 `project list` / `task list` / `status` / `doctor` / `check` 支持 `--json`：输出统一 `schemaVersion: 1`，时间使用 ISO-8601，保留原始描述与状态字段；出错时返回结构化 `error: { code, message }`（`status` 另带 `scope` / `target`，`task wait` 另带 `target`），退出码为 1；未加 `--json` 时保持原有输出（`check` 默认仍为 JSON）。`task wait <project>/<version> --json` 的进度与补绑提示走 stderr，stdout 只输出最终结果对象（`all_completed` / `attention` / `timeout` / `no_agents` / `error`）
- **aw docs**: README、帮助文本与版本模板补充 `--json` 与 `task wait` 用法；iTerm2 会话协作补充必须遍历 `windows → tabs → sessions` 比较 UUID（禁用 `first session whose ...`，会报 -1728）以及 `write text ... newline yes` 的发送要求

### BUG 修复

- **aw watchdog**: 存活但尚未产生 Codex thread 的新会话在巡检时返回 `awaiting_input`，不再误报 `rollout_missing` 并触发异常通知

## [1.2.14] - 2026-12-24

### BUG 修复

- **aw bind**: 修复新拉起的 Codex 会话在发送第一条消息前不会产生持久化 thread，导致 `task open` 后主 Agent 一直显示未 bind 的问题；`task new` / `task open` / `task add` 现在会后台启动 `bind-watch`，首次输入产生 thread 后按 cwd 自动补绑，绑完自动退出
- **aw task list / status / doctor**: 存活但尚未产生 thread 的会话显示为「待首次输入」/ `awaiting_input`，不再误报为 bind 失败；补绑读写增加进程锁，避免后台监听、巡检和手动命令并发覆盖 registry 与 AGENTS.md

## [1.2.13] - 2026-12-24

### 功能补全

- **aw task**: 所有任务统一为「主 Agent + 各仓库子 Agent」，单仓库任务不再省略主 Agent；`task new` / `task open` / `task add` 固定使用 main-top 布局，子 Agent 始终挂到主 Agent 下
- **aw task open**: 旧单仓库任务缺少主 Agent 时自动在新 tab 补齐并尽量恢复原子 Agent thread，旧分屏保留不自动关闭
- **aw doctor / status**: 缺少主 Agent 改为任务异常；`task add` 始终要求主 Agent 存活，`bind` 与父子关系校验不再区分仓库数量

## [1.2.12] - 2026-12-24

### 功能补全

- **aw task done**: 新增 `cli aw task done [p/v]` 结束任务：无参数时列出未完成任务，交互前完整预检（iTerm 可达、无存活分屏、主仓库与 worktree 干净、无未完成 git 操作、基线未被其他 worktree 占用）；预检通过后询问是否推送基线（默认是）并二次确认（默认否）；按仓库串行 `git merge --no-ff` 合入基线，删除 worktree 与已合并的本地任务分支，注销该任务 Agent（registry / state / panes）；写入 `doneAt` / `mergedAt` / `mergeCommit` / `pushedAt` / `cleanedAt`，多仓库失败立即停止并支持修复后重跑续做；`task clean` 保留为只清 worktree 的救援命令
- **aw worktree**: `task new` / `task add` 选择基线分支时禁止 `main` / `master`（`stable`、`develop` 等集成分支允许）；已完成任务不能 `task open` 或追加仓库
- **aw status**: 展示任务已完成状态与完成时间，worktree 表增加合并 / 推送 / 清理状态，已完成任务不再误报无 Agent

### BUG 修复

- 无

## [1.2.11] - 2026-12-23

### 功能补全

- **aw task wait**: 新增 `cli aw task wait [p/v]` 阻塞等待命令（供主 Agent 调用）：默认按当前 Codex thread 识别主 Agent，实际轮询子 Agent 的 running / between_steps / completed 等状态，全部完成或出现需要处理的状态后返回；支持 `--timeout` 与 `--interval`，`aborted_429` 在 watchdog 已加载时继续等待自动续跑
- **aw templates**: 版本模板保留通用的阻塞等待约束，生成版本 `AGENTS.md` 时注入 `cli aw task wait` 指引；若 shell 工具返回仍在运行的会话，主 Agent 必须继续等待会话退出。429 只交给 watchdog，不手工重复补发

## [1.2.10] - 2026-12-23

### 功能补全

- **aw project**: `project init` 新增项目短名 `displayName`（默认等于项目 ID）；`project add` 从仓库本地分支选择默认分支，同一仓库不可重复登记到任意项目；移除端口字段与自动启动服务配置，旧记录的 `port` 仅做兼容读取
- **aw worktree**: `task new` / `task add` 为每个参与仓库选择基线分支，固定创建 `aw-version/<version>` 分支与 `<仓库父目录>/aw-worktrees/<project>/<version>/<repoId>` worktree；创建前预检并确认，任一失败自动回滚本次 worktree 与分支；任务记录新增 `repoPlans`（schema 2）
- **aw task**: 新增 `task clean [p/v]` 清理 worktree（保留本地分支与版本文档，脏目录二次确认）；`task open` 先校验存活会话与 worktree 目录/分支，支持 `--force` 覆盖存活检查；`task add` 追加仓库同样创建 worktree，主 Agent 不存活时不修改状态
- **aw status**: 新增 `cli aw status [project | project/version]`，查看项目、版本、worktree 与 Agent bind/存活状态
- **aw templates**: 内置模板移除端口与 Apifox 相关约定，仓库小节固定写入「改完代码自动 commit push：是」

### BUG 修复

- 无

## [1.2.9] - 2026-12-22

### 功能补全

- **aw templates**: 重写内置项目模板（`templates/aw/project`）——`README.md` 只描述项目，`AGENTS.md` 只约定人与 Agent 的协作；移除 `cli aw`、私有 workspace 路径等与项目开发无关的说明
- **aw**: 版本目录的 `README.md` 改由 `_template/README.md` 占位符渲染（不再用硬编码文案覆盖）；创建项目时不再替换 `_template/` 内的占位符

## [1.2.8] - 2026-12-22

### BUG 修复

- **aw**: 交互式选择项目 / 版本时按终端显示宽度截断长描述，选中后只回显 ID，避免选项换行错位
- **input**: 修补 `inquirer-search-list` 按键监听泄漏——提示结束后释放 keypress 订阅并在关闭时清理，修复多级交互后出现 `MaxListenersExceededWarning` 及旧选项重复渲染

## [1.2.7] - 2026-12-22

### BUG 修复

- **aw**: `cli aw` 无参数进入交互菜单时改为按类型分组（`project` / `task` / `start` / `stop` / `config` / `doctor`），选择 `project` 或 `task` 后再进入对应子操作菜单，与顶层 `cli` 菜单风格保持一致

## [1.2.6] - 2026-12-22

### 功能补全

- **aw**: 新增 `cli aw` 任务编排能力（从原 workspace 插件 `agent-watchdog` 全量 TS 重写迁入）：
  - `project init|list|add`：内置项目模板（`common/`、`_template/`、`versions/`、`AGENTS.md`、`README.md`），项目与仓库元数据存于 `<workspace>/.aw/projects/<project>.json`
  - `task new|list|open|add`：交互式选项目/版本/仓库，从 `_template/` 初始化版本，在当前 iTerm 窗口新 tab 按 main-top 布局拉起分屏（单仓库不建主 Agent），并自动维护版本 `AGENTS.md` 的 `## 项目` 小节
  - `start|stop`：通过 launchd 管理 429 自动续跑看护；`config` 管理 `~/.aiclirc` 的 `aw.workspace`；`doctor` 体检元数据与运行态一致性
  - 看护运行态迁至 `~/.aw/`（registry / state / config / logs / panes），保留 `pane` / `bind` / `check` 内部命令

## [1.2.5] - 2026-10-18

### 功能补全

- **skills**: 新增仓库级 `skills/` 目录，沉淀可对外提供的独立能力：`souche-deploy`（DevOps 部署流程，纯 curl）、`souche-sync`（依赖同步到内部源，纯 bash），不依赖 cli 即可执行

## [1.2.4] - 2026-10-18

### 功能补全

- **stats**: 新增 `cli stats` 命令与本机调用计数——入口自动累计调用次数（总数 + 各命令明细），存于 `~/.aiclirc` 的 `stats` 字段，并记录首次/最近调用时间

## [1.2.3] - 2026-08-07

### BUG 修复

- **git rebase**: 变基失败时不再遗留 stash——失败后自动 `git rebase --abort` 回滚并恢复暂存的更改；恢复失败时明确提示手动 `git stash pop` 并设置非零退出码
- **git pullAndMerge**: 修复暂存恢复逻辑的两个缺陷——`stash pop` 失败不再吞掉原始错误（改为提示手动恢复并设置退出码）；恢复前先校验当前分支，不在原分支时拒绝自动 pop 避免在错误分支应用更改

## [1.2.2] - 2026-08-07

### 功能补全

- **git push**: 进入提交交互前先输出 `git status` 展示当前变更内容，方便输入提交信息前确认改动范围（工作区干净时仍直接推送，不额外输出）
- **post-git-pull 钩子**: 项目自身 `.clihooks/post-git-pull` 改为 `pnpm install` + `pnpm run build`，git pull 后自动同步依赖并重新构建（替换原先不适用于本项目的 `uv sync`）

## [1.2.1] - 2026-08-06

### 架构优化

- **服务间解耦**: 消除 `services/git/` 内 4 处跨服务引用，所有命令自实现不再互相调用：
  - `push.ts`: 不再调用 `pull()`，改为内联 `git pull`（避免触发 `git-pull` hook），`getCurrentBranch`/`commitTypes` 迁至 `utils/git.ts`
  - `rebase.ts`、`pullAndMerge.ts`: `getCurrentBranch` 改从 `utils/git.ts` 导入
  - `initAndPush.ts`: `commitTypes` 改从 `utils/git.ts` 导入
  - `pull.ts`: 拉取失败时设置 `process.exitCode = 1`，修复失败仍返回 0 的静默问题
  - **失败退出码统一**: 所有命令失败统一非零退出（`process.exitCode = 1`）：`push`/`clone`/`stash`/`rebase`/`pullAndMerge`/`initAndPush`/`add`/`use`/`install`/`update`/`clean`/`cache`/`deploy`/`sync` 的失败 catch 均补充退出码，`index.ts` 顶层 catch 兜底未捕获异常

## [1.2.0] - 2026-08-06

### 功能补全

- **项目级 hook 机制**: 新增 `utils/hook.ts` 通用 hook runner，支持项目级 `.clihooks/` 钩子
  - 命名规则: `pre-<command>` / `post-<command>`（如 `.clihooks/pre-git-pull`）
  - hook 用 Node 执行（跨平台，Windows 兼容），通过 `git rev-parse --show-toplevel` 定位仓库根
  - 执行前交互确认（默认 yes 回车即执行），失败仅提示不中断主命令
- **git pull 接入 hook**: `pull.ts` 在拉取前执行 `pre-git-pull`、拉取成功后执行 `post-git-pull`，可用于 `git pull` 后自动 `uv sync` 等场景

## [1.1.0] - 2026-07-27

### 架构优化

- **跨平台兼容**: 全面适配 Windows 运行环境：
  - `gs/add.ts`: SSH config `IdentityFile` 路径转前斜杠，避免 Windows 反斜杠导致解析歧义
  - `tests/exec.test.ts`: `false`/`echo` 命令替换为 `node -e`，消除 Windows 无对应命令的问题
  - `tests/gs-config.test.ts`、`tests/git.test.ts`: 路径断言改用 `path.join`，消除硬编码 `/` 分隔符

## [1.0.9] - 2026-07-19

### 功能补全

- **原始需求归档**: 将所有原始需求文档整理至 `agents/原始需求/`，排除 undo 需求
- **最终结果文档**: 为 4 个原始需求（_init、gitInitAndPush、gitPullAndMerge、soucheSync）生成需求分析.md 和流程架构.puml
- **souche-deploy-flow.puml**: 在项目根目录生成 `cli souche deploy` 的 PlantUML 流程架构图

## [1.0.8] - 2026-07-18

### 架构优化

- **AGENTS.md**: 重写工作流规则，覆盖架构总览、代码规范、开发工作流、测试、依赖管理等完整说明

## [1.0.7] - 2026-07-17

### 架构优化

- **chalk → picocolors**: 替换颜色库，更轻量（零依赖），API 一致
- **输出美化**: 全项目统一输出风格：
  - 步骤标题用 `▶` + `cyan bold` 标记
  - 成功用 `✔` + `green`，失败用 `✖` + `red`
  - 警告/取消用 `yellow`
  - 次要信息用 `dim`
- **cli-table3**: 替代 `gs/list.ts`、`gs/current.ts` 的手工 `padEnd` 表格排版
- **withSpinner**: 创建 spinner 工具函数，用于 `gs/test.ts` SSH 连接测试（10s 超时，显示加载动画）

## [1.0.6] - 2026-07-17

### BUG 修复

- **cli --help**: 修复 `cli --help` 被当作未知命令的问题，全局帮助现在正确显示
- **utils/git**: 修复 `git status --porcelain` 中含空格文件名解析错误
- **错误处理**: 创建 `getErrorMessage()` 统一处理非 Error 抛出，替换 15 处 `(error as Error).message`
- **空 catch**: `readAiclirc` 解析失败、配置迁移失败、切回原分支失败添加错误输出

### 架构优化

- **readPackageJson**: 抽取共享工具函数，消除 `run.ts`/`sync.ts`/`deploy.ts` 中重复的 `package.json` 读取
- **createController**: 抽取共享控制器工厂，4 个控制器减少 ~127 行样板代码
- **install.ts**: 移除冗余的 `cmd` 变量（三元运算恒等）

### 功能补全

- **帮助文本**: `-v` / `-h` 短选项加入帮助文本

### 移除

- **fuse.js**: 移除模糊搜索依赖；pullAndMerge / rebase 改为子串匹配

### 测试

- **getErrorMessage**: 新增 4 个测试用例（Error / string / object / null）
- **readPackageJson**: 新增 2 个测试用例（存在 / 不存在）

## [1.0.5] - 2026-07-17

### BUG 修复

- **git push**: 修复在无远程跟踪的分支（如新分支）上 push 时 `git pull` 和 `git log origin/branch..HEAD` 崩溃的问题；自动检测远程分支是否存在，不存在则跳过拉取并使用 `-u` 推送

### 功能补全

- **git branch**: 新增 `switch`（切换分支）选项，放在操作列表第一位；通过 search-list 选择目标分支并执行 `git checkout`

## [1.0.4] - 2026-07-16

### BUG 修复

- **souche deploy**: 修复 `search-list` 选中流水线/分支后回显 `[object Object]` 的问题，打补丁 `inquirer-search-list` 改用 `choice.name` 作为选中回显文本

## [1.0.3] - 2026-07-16

### 功能补全

- **souche deploy**: 所有 inquirer 列表选择统一使用 `search-list` 支持模糊搜索

## [1.0.2] - 2026-07-15

### 架构优化

- **gs 配置存储迁移**: SSH 配置元数据从 `~/.ssh/gs-config.json` 迁移至 `~/.aiclirc`，统一 CLI 配置管理
- 旧配置自动迁移：首次读取时从 `~/.ssh/gs-config.json` 导入数据，原文件备份为 `.bak`
- `formatConfigLine` 容错：`keyType` 缺失时显示 `-` 而非 `undefined`

### 功能补全

- **souche deploy**: 新增 `cli souche deploy` 命令，支持一键部署当前项目到 Souche DevOps
  - 自动管理 `~/.aiclirc` 配置文件中的 `_security_token_inc`
  - 检查 token 有效性，失效时交互式引导用户重新输入
  - 读取 package.json, 查询应用、选择流水线、选择分支，最终触发构建
  - 首次选择应用后自动绑定当前路径 + appId 到 `~/.aiclirc`，下次部署跳过应用选择
- **API 层**: 新增 `src/apis/index.ts`，封装 7 个 Souche DevOps 接口调用
- **类型声明**: 新增 `src/types/api.d.ts`，声明所有 API 请求/响应类型
- **souche controller**: `deploy` 子命令已接入交互菜单，支持 `cli souche deploy` 直达

## [1.0.1] - 2026-07-14

### BUG 修复

- **git push**: 修复 `.trim()` 误删 `git status --porcelain` 首列空格导致 `hasStaged` 误判为 true，恢复文件选择流程
- **git push**: 提交失败后自动 `git reset` 回滚暂存状态，避免重试时误入"已暂存"路径
- **spawn**: 错误消息现在包含命令的 stderr 输出，方便排查失败原因
- **spawn**: 含空格的参数在日志/错误消息中用双引号包裹，消除显示歧义
- **spawn/inquirer 兼容性**: 将 `{ stdio: 'inherit' }` 改为 `{ stdio: ['ignore', 'inherit', 'inherit'] }`，避免 `spawnSync` 继承 stdin 导致 inquirer 的 readline 在 Node.js v24 上崩溃

## [1.0.0] - 2025-07-13

### 安全修复

- **命令注入修复**: 将所有用户输入拼接到 shell 命令的调用点从 `execSync` 字符串拼接迁移到 `spawnSync` 参数数组，彻底消除注入风险
- 新增 `spawn(command, args[])` 工具函数，底层使用 `spawnSync`，不经过 shell

### BUG 修复

- **git push**: 提交失败后自动回滚暂存状态，避免重试时误判为"已暂存变更"而跳过文件选择；错误信息现在包含 git stderr 输出
- **souche/sync**: 将并行 sync 批次大小从 10 降至 5，避免并发过高导致执行失败
- **gs/test.ts**: 修复 SSH 测试输出无法捕获的问题（移除 `stdio:'inherit'`，改用 capture stdout/stderr 判断成功关键词）
- **gs/del.ts**: 用 `existsSync` 前置检查替代空 `catch`，不再静默吞异常
- **node/update.ts**: pnpm 的 depType 选择（all/prod/dev）现在实际生效
- **pullAndMerge.ts**: 修复 stash 安全风险，使用 `try/catch/finally` 确保异常时恢复暂存并切回原分支
- **push.ts**: 修复 `gs/current.ts` 残留的 `exec` 命令注入

### 架构优化

- **抽取公共代码**: 将 `push.ts` 和 `initAndPush.ts` 中重复的文件选择逻辑提取为 `selectFilesAndStage()` 共享函数
- **Controller 鲁棒性**: 4 个 controller 的 switch 均加上 `default` 分支
- **动态列宽**: `gs/list.ts` 和 `gs/current.ts` 从硬编码 `padEnd(n)` 改为根据数据内容动态计算
- **类型收窄**: `gs-config.ts` 中 `!c.deleteTime` → `c.deleteTime == null`，同时捕获 `null` 和 `undefined`
- **测试目录**: 测试文件统一移至项目根目录 `tests/` 下

### 功能补全

- **node cache**: 新增缓存清理命令，自动识别 pnpm/yarn/npm 并执行对应缓存清理操作
- **CLI 非交互模式**: 支持 `cli <command> <subcommand>` 直达子命令，`cli --version` 查看版本，`cli --help` 查看帮助
- **Git stash 管理**: 暂存更改 / 选择恢复特定暂存 / 查看暂存列表，支持带说明暂存
- **Git log**: 查看最近 N 条提交历史（含 `--oneline --graph --decorate`）
- **Git status**: 快捷查看工作区状态
- **Git branch**: 创建分支（可选立即切换）和删除分支（安全确认）
- **Git rebase**: 模糊搜索目标分支，自动暂存未提交变更，执行变基
- **列表输入过滤**: 长列表（commit 类型 13 项、菜单 10 项、分支列表等）支持输入文字过滤 + 箭头选择
- **push 智能状态检测**: 工作区干净时直接推送（显示包含的提交）、仅暂存时跳过文件选择、有未暂存时完整流程
- **node run**: 列举当前项目 package.json 的 scripts，选择并自动执行（自动识别 pnpm/npm/yarn）

### 工程化

- **ESLint + Prettier**: 引入 ESLint flat config + Prettier，统一代码风格，支持 `pnpm lint` / `pnpm format`
- **Vitest 测试框架**: 引入 Vitest，4 个测试文件 18 个用例覆盖核心工具函数，支持 `pnpm test`
- **.gitignore**: 清理废弃条目 `.eslintcache`，添加 `pnpm-debug.log*`
- **prepublishOnly**: `npm run build` → `pnpm run build`
- **package.json**: 添加 `engines` 和 `packageManager` 字段保证环境一致

### 移除

- **nvm 功能**: 删除 `nvm.ts`（`execSync` 无法持久化到用户 shell，切换 Node 版本请直接使用 `nvm use`）
- **package.json**: 删除 `packageManager` 字段，避免因本地 pnpm 版本与声明不符导致 Corepack 报错

### 文档

- **README**: 全面重写，补充所有新命令、CLI flags、开发命令说明
- **CHANGELOG**: 新增本文件
- **AGENTS.md**: 新增工作流规则文件，自动指导 agent 完成功能后更新文档并提交代码
