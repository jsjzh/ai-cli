# CLI - 命令行工具集

交互式命令行工具集，整合日常开发中的 Git 操作、SSH 配置管理、Node.js 包管理及内部工具链。长列表支持输入过滤搜索，避免逐项翻找。

## 安装

```bash
pnpm link --global
```

安装后在终端输入 `cli` 即可使用交互式菜单。也支持直达子命令：

```bash
cli git push          # 跳过菜单，直接进入推送流程
cli node clean        # 跳过菜单，直接进入清除重装
cli --help            # 查看帮助
cli --version         # 查看版本
```

## 命令

### git - Git 操作

| 命令           | 说明                                                                                 |
| -------------- | ------------------------------------------------------------------------------------ |
| `push`         | 先拉取远程更新，自动判断状态：干净则直推、有变更则先展示 `git status` 再进入提交流程 |
| `pull`         | 拉取当前分支最新代码                                                                 |
| `clone`        | 克隆仓库，可指定地址、分支、深度、文件夹名称                                         |
| `pullAndMerge` | 输入分支名匹配，切换到目标分支拉取，切回原分支合并，可选推送                         |
| `initAndPush`  | 在当前目录初始化 Git 仓库，添加远程，首次提交并推送                                  |
| `stash`        | 暂存管理：暂存更改 / 选择恢复特定暂存 / 查看暂存列表                                 |
| `log`          | 查看最近 N 条提交历史（含 graph 可视化）                                             |
| `status`       | 查看工作区状态                                                                       |
| `branch`       | 创建分支（可选切换）或删除分支                                                       |
| `rebase`       | 输入分支名匹配目标分支，自动暂存并执行变基                                           |

#### 项目级 hook（`.clihooks/`）

在项目根目录创建 `.clihooks/` 文件夹，可挂载 pre/post 钩子，随仓库共享到所有机器。

- 命名规则: `pre-<命令>` / `post-<命令>`，用 Node 编写（跨平台）
- 当前支持: `git pull` → `.clihooks/pre-git-pull` / `.clihooks/post-git-pull`
- 执行前会交互确认（回车默认执行，输 n 跳过），失败仅提示不中断主命令

```bash
# 示例: .clihooks/post-git-pull —— git pull 后自动同步 Python 依赖
#!/usr/bin/env node
const { execSync } = require('child_process');
try { execSync('uv sync', { stdio: 'inherit' }); } catch {}
```

### gs - Git SSH 配置管理

管理多套 Git SSH 身份（如个人、工作），每套配置独立密钥对。

| 命令      | 说明                                                 |
| --------- | ---------------------------------------------------- |
| `add`     | 新增 SSH 配置，自动生成密钥、写入 ~/.ssh/config      |
| `list`    | 以表格形式列出所有活跃的 SSH 配置                    |
| `test`    | 测试指定 SSH 配置的连接是否正常（ssh -T）            |
| `use`     | 应用指定配置的 user.name / user.email（本地/全局）   |
| `del`     | 软删除 SSH 配置（删除密钥文件，保留 gs-config 记录） |
| `current` | 查看当前 Git 身份信息，并匹配已存储的配置            |

### node - Node.js 包管理

自动识别 pnpm / yarn / npm。

| 命令      | 说明                                                                      |
| --------- | ------------------------------------------------------------------------- |
| `run`     | 列举 package.json 中的 scripts，选择并执行                                |
| `install` | 自动检测包管理器并安装依赖                                                |
| `update`  | 选择更新范围（全部/prod/devDeps），更新依赖                               |
| `clean`   | 删除 node_modules 和 lock 文件，重新安装                                  |
| `cache`   | 清理包管理器缓存（pnpm store prune / yarn cache clean / npm cache clean） |

### souche - 内部工具

| 命令     | 说明                                                              |
| -------- | ----------------------------------------------------------------- |
| `deploy` | 交互式选择应用/流水线/分支，触发 Souche DevOps 构建部署           |
| `sync`   | 分批同步 package.json 中的依赖到内部 npm 仓库，自动切换 Node 版本 |

### aw - Agent Workspace 任务编排

管理 agent-workspace 的目录与仓库元数据；每个版本按仓库创建独立 worktree，并在 iTerm2 当前窗口的 tab 里按 main-top 布局拉起 Agent 会话（默认 Codex，runtime 通过适配器扩展，内置 `codex` 与 `qodercn`）：主 Agent 固定在顶部整行，各仓库子 Agent 在下。单仓库任务同样是主 Agent + 1 个子 Agent。

| 命令                                                          | 说明                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `project init`                                                | 新建项目：输入项目 ID、短名与描述，从内置模板生成项目骨架                                                                                                                                                                                                                                                                      |
| `project list [--json]`                                       | 列出项目及已登记的仓库（ID / 角色 / 路径 / 默认分支）；`--json` 输出稳定结构                                                                                                                                                                                                                                                   |
| `project add`                                                 | 给项目登记仓库（路径需为 git 仓库，从本地分支选择默认分支，同一仓库不可重复登记）                                                                                                                                                                                                                                              |
| `task new`                                                    | 选项目 → 输入版本号 → 选仓库与基线分支 → 写目标 → 选主/子 Agent 默认 runtime（仅一个可用 runtime 时自动跳过）与逐仓库覆盖，选择是否把新分支推到远端（默认是），创建 `aw-version/<version>` worktree 并拉起 iTerm 分屏                                                                                                                                              |
| `task list [--all] [--json]`                                  | 列出在册 Agent、父子关系、状态与 bind 情况；`--json` 输出稳定结构                                                                                                                                                                                                                                                              |
| `task open [p/v]`                                             | 在当前 iTerm 窗口新 tab 按 main-top 重新拉起版本分屏（旧单仓库任务自动补齐主 Agent；按任务保存的 runtime 恢复已 bind 会话，不重新询问；`--force` 覆盖存活会话检查）                                                                                                                                                            |
| `task add [p/v]`                                              | 给已有版本追加仓库（选仓库与基线 → 选择是否把新分支推到远端，默认是 → 建 worktree → 在存活主 Agent 所在 tab 追加分屏）                                                                                                                                                                                                                                                        |
| `task done [p/v]`                                             | 结束任务：预检存活分屏与工作区 → 把 `aw-version/<version>` 以 `--no-ff` 合入基线分支 → 询问是否推送基线（默认是）→ 二次确认（默认否）→ 删除 worktree 与本地任务分支、注销该任务 Agent → 自动把 `projects/<project>/` 与 `.aw/projects/<project>.json` 的改动提交到 workspace 本地 git（仅本地、不 push）；失败可修复后重跑续做 |
| `task clean [p/v]`                                            | 救援命令：只清理版本 worktree（保留本地分支与版本文档；脏目录需二次确认）                                                                                                                                                                                                                                                      |
| `task wait [p/v] [--json]`                                    | 供主 Agent 阻塞等待当前版本的子 Agent：全部完成或出现需要处理的状态后返回；429 继续由 watchdog 处理；`--json` 输出最终结果对象                                                                                                                                                                                                 |
| `status [p \| p/v] [--json]`                                  | 查看项目与版本详情：任务状态（进行中/已完成）、worktree 合并/推送/清理状态、Agent bind 与存活状态；`--json` 输出稳定结构                                                                                                                                                                                                       |
| `start` / `stop`                                              | 启动 / 停止 429 自动续跑看护（launchd `com.wireless.agent-watchdog`）                                                                                                                                                                                                                                                          |
| `config [path]`                                               | 查看 / 配置 workspace 目录（保存在 `~/.aiclirc` 的 `aw.workspace`）                                                                                                                                                                                                                                                            |
| `doctor [--json]`                                             | 体检 workspace 元数据、AGENTS.md、worktree、registry、iTerm/launchd 一致性；`--json` 输出结构化检查结果                                                                                                                                                                                                                        |
| `pane` / `bind` / `bind-watch` / `check [--dry-run] [--json]` | 内部命令：记录 iTerm session、绑定 Agent 会话（Codex 为 thread）、后台补绑新会话、看护巡检；`check --json` 输出结构化巡检结果                                                                                                                                                                                                  |

- 项目与版本元数据保存在 `<workspace>/.aw/projects/<project>.json`，运行态（registry / state / logs / panes）在 `~/.aw/`。
- 任务 worktree 固定放在各仓库父目录的 `aw-worktrees/<project>/<version>/<repoId>`，分支固定为 `aw-version/<version>`；`task new` / `task add` 会询问是否把新分支推到远端（默认是，推送并设置 upstream，失败只告警不阻断任务创建）；子 Agent 后续的 commit + push 仍由各自按版本 `AGENTS.md` 自行执行（cli 不代为执行）。
- Agent runtime 由 `src/utils/aw/runtimes.ts` 的适配器注册表管理，内置 `codex` 与 `qodercn`（Qoder CN CLI 仅在本机可执行 `qodercn` / `qoderclicn` 时出现在选择菜单里，可见 `qodercn` 也接受 `~/.qoder-cn/entry/qodercn`、`~/.local/bin/qoderclicn` 两个已知安装路径）。每个 Agent 独立保存 runtime：任务记录 `mainRuntime` / `subRuntime`，`RepoPlan.runtime` 可逐仓库覆盖，Agent / Pane 记录各自 runtime；旧数据缺 runtime 一律按 `codex` 处理。启动命令会 export `AW_AGENT_ID`，`task wait` 优先按它识别主 Agent；runtime 自带重试 429 时 watchdog 跳过（`runtime_handles_retries`），未注册 runtime 巡检返回 `unknown` 不误判完成。`doctor` 会在已登记的 runtime 找不到可执行命令时给出告警。
- Qoder CN runtime（`qodercn`）：新会话执行 `qodercn --permission-mode bypass_permissions`（= 绕过权限确认的全权限模式，务必确认使用场景），恢复会话执行 `qodercn --resume <sessionId> --permission-mode bypass_permissions`；会话落盘在 `~/.qoder-cn/projects/<encoded-cwd>/<sessionId>/state.json`（启动即写入）与 `<sessionId>.jsonl`（transcript），可用 `QODERCN_CONFIG_DIR` / `QODER_CONFIG_DIR` 覆盖配置根目录。Qoder 不会把会话 ID 注入子进程环境，自动绑定依赖 `state.json` / transcript 按 cwd 反查；`QODER_SESSION_ID` 仅在手动 export 时作为兜底。transcript 里只有 `origin.kind === "human"` 的 user 记录算人类 prompt，`tool_result` 不算；`stop_reason === "end_turn"` 才算一轮完成，`tool_use` 视为进行中；API 错误（`isApiErrorMessage` 的 assistant 记录或 meta user 的 `[API Error: ...]`）配合屏幕错误证据参与 429 判定；屏幕以 `Generating...` / `Thinking...` / `esc to cancel` / `Waiting for model availability` 等判定进行中，输入框占位符 `Type your message or @path/to/file` 表示空闲。
- 会话 ID 的落盘时机因 runtime 而异：Codex 要等第一次输入才产生 thread，Qoder CN 启动后即写入 `state.json`。`task new` / `task open` / `task add` 会后台启动 `bind-watch`，为存活但未绑定的分屏按 cwd 自动补绑，完成后自动退出。等待绑定期间，`task list` / `status` 显示「待绑定」，`doctor` 不再将其误报为 bind 失败。
- 每个任务固定有一个主 Agent，仓库数量只决定子 Agent 数量；版本 `AGENTS.md` 始终保留主 Agent 小节，子 Agent 的 parentId 始终指向主 Agent。版本 `AGENTS.md` 的 `## 项目` 小节由 `task new` / `task open` / `task add` / `bind` 自动维护，记录每个 Agent 的目录、会话 ID（Codex 写作 `codex cli session`，其他 runtime 写作 `<runtime> session`）与 iTerm2 session UUID。旧单仓库任务执行 `task open` 时会自动补齐主 Agent，并在新 tab 尽量恢复原子 Agent 会话。
- 向 Agent TUI（Codex / Qoder CN）发送任务文本时，`write text "..."` 只负责写入输入框，必须再单独发送一次 `write text "" newline yes` 才会提交；`write text "..." newline yes` 的尾随换行会被 bracketed paste 当作粘贴内容，不会触发提交。
- `task wait` 不进入交互菜单，默认按 `AW_AGENT_ID` 识别主 Agent（其次兼容各 runtime 的会话环境变量与 cwd），也支持显式传入 `<project>/<version>`；`--timeout` 默认 1800 秒，`0` 表示不超时，`--interval` 默认 5 秒。主 Agent 必须等待该命令真正退出（shell 工具返回后台会话时继续等待该会话），不能只启动命令就结束本轮。子 Agent 429 仍只由 watchdog 自动续跑。
- 只读命令 `project list` / `task list` / `status` / `doctor` / `check` 支持 `--json`：输出带 `schemaVersion: 1`，时间字段使用 ISO-8601，字段保留原始值（描述不按表格截断）；出错时返回结构化 `error: { code, message }`（`status` 另带 `scope` / `target`，`task wait` 另带 `target`）并将退出码置为 1；未加 `--json` 时保持原有输出（`check` 默认输出本就是 JSON）。`task wait <project>/<version> --json` 的进度与补绑提示写入 stderr，stdout 只在结束时输出一个结果对象（`status` 为 `all_completed` / `attention` / `timeout` / `no_agents` / `error`）；`all_completed` 与 `no_agents` 退出码为 0，其余异常退出码为 1。
- `task done` 完成后会自动对 workspace 做一次收尾提交：仅当 workspace 是本地 git 仓库，且范围限定为 `projects/<project>/` 与 `.aw/projects/<project>.json`（`git commit -- <pathspec>`，不会带走并行任务已暂存的改动），提交信息 `chore(aw): 完成 <project>/<version>`；绝不 push。workspace 不是 git 仓库或无改动时跳过；提交失败只告警不改变任务完成状态。之后新增的文档改动（上线准备、发布记录等）由主 Agent 继续手动 `git add/commit`。
- `task done` 不允许基线分支为 `main` / `master`；必须合并（`git merge --no-ff`），不提供「不合并」选项。多仓库按顺序串行处理，任一仓库合并或推送失败立即停止并保留现场，不回溯已成功收尾的仓库；修复后重跑会跳过已合并/已推送/已清理的步骤。全部成功后写入 `doneAt` / `mergedAt` / `mergeCommit` / `pushedAt` / `cleanedAt`，保留版本目录与 aw 记录，仅删除 worktree 与已合并的本地任务分支（远端 `aw-version/<version>` 分支保留不删），并注销该任务的 Agent 登记（不停止全局 429 看护，也不会自动关闭 iTerm 分屏）。`task clean` 仅作为只清 worktree 的救援命令。
- 429 判定口径：Codex 优先看 rollout 的 task_started/task_complete/turn_aborted 事件 + 屏幕证据；Qoder CN 看 transcript 中最近一轮之后出现的 API 错误记录 + 屏幕证据（错误超过 `maxAbortAgeSeconds` 后不再当作 429，转为 `aborted_other`）。按退避与日/轮预算自动补发续跑，不检查任务产物。

### stats - 调用统计

记录本机 `cli` 的历史调用次数（总数 + 各命令明细）。

| 命令    | 说明                     |
| ------- | ------------------------ |
| `stats` | 查看本机累计调用次数明细 |

> 计数自本功能上线后开始累计，此前的调用无法回溯。

### skills - 能力沉淀

仓库 `skills/` 目录存放可独立执行的能力（agent skill 格式，`<name>/SKILL.md`），不依赖 cli，可直接对外提供。将对应目录软链或拷贝到 `.opencode/skills/`（项目级）或 `~/.config/opencode/skills/`（全局）即可被 agent 加载。

| Skill           | 说明                                                          |
| --------------- | ------------------------------------------------------------- |
| `souche-deploy` | 通过 DevOps HTTP 接口触发 Souche 项目构建部署（纯 curl 流程） |
| `souche-sync`   | 把依赖同步到 Souche 内部 npm 源（纯 bash 流程）               |

## 数据存储

- CLI 全局配置：`~/.aiclirc`（含 SSH 配置、Deploy token/绑定、调用统计、aw workspace 等）
- aw 运行态（registry / state / config / logs / panes）：`~/.aw/`
- SSH 密钥文件：`~/.ssh/`
- SSH 客户端配置：`~/.ssh/config`

## 开发

```bash
pnpm build        # 编译 TypeScript
pnpm lint         # ESLint 检查
pnpm format       # Prettier 格式化
pnpm test         # 运行测试
```

## 技术栈

TypeScript + Node.js + Inquirer（交互式提示）+ Picocolors（彩色输出）+ cli-table3（表格排版）+ nanospinner（加载动画）
