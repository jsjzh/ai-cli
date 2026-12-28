import inquirer from 'inquirer';
import bind from '../services/aw/bind';
import bindWatch from '../services/aw/bind-watch';
import check from '../services/aw/check';
import config from '../services/aw/config';
import doctor from '../services/aw/doctor';
import messageSend from '../services/aw/message-send';
import pane from '../services/aw/pane';
import projectAdd from '../services/aw/project-add';
import projectInit from '../services/aw/project-init';
import projectList from '../services/aw/project-list';
import start from '../services/aw/start';
import status from '../services/aw/status';
import stop from '../services/aw/stop';
import taskAdd from '../services/aw/task-add';
import taskClean from '../services/aw/task-clean';
import taskDispatch from '../services/aw/task-dispatch';
import taskDone from '../services/aw/task-done';
import taskList from '../services/aw/task-list';
import taskNew from '../services/aw/task-new';
import taskOpen from '../services/aw/task-open';
import taskWait from '../services/aw/task-wait';

export const AW_HELP = `Agent Workspace 任务编排（aw）:
  project init          新建项目（短名 + 描述，从内置模板复制 project 骨架）
  project list [--json]           列出已有项目及其登记仓库
  project add                     给项目登记一个仓库（路径 / 角色 / 默认分支）
  task new                        选项目 → 输入版本号 → 选仓库与基线分支 → 写目标 → 选主/子 Agent runtime（可逐仓库覆盖）→ 选择是否推送新分支（默认是），创建 worktree 并拉起 iTerm tab 分屏
  task list [--all] [--json]      列出在册 Agent 及其父子关系与状态
  task open [p/v]                 重新拉起某个版本的 iTerm tab 分屏（固定 main-top；旧任务补齐主 Agent；--force / --new）
  task add [p/v]                  给已有版本追加仓库（选仓库与基线 → 选择是否推送新分支，默认是 → 建 worktree → 追加分屏）
  task dispatch <p/v> <repoId> --brief <path> [--wait] [--timeout 秒] [--json]
                                  主 Agent 下发任务：拷贝 brief 到 /tmp handoff，向子 Agent 发派发 prompt 并记录 dispatch
  task done [p/v]                 合并任务到基线、推送基线（可选）并清理 worktree/分支、注销 Agent；自动提交 workspace 文档（仅本地）
  task clean [p/v]                救援命令：只清理 worktree（保留本地分支与版本文档）
  task wait [p/v] [--json] [--require-all]
                                  阻塞等待已 task dispatch 的子 Agent 结束（供主 Agent 调用；429 交由 watchdog）
  message send <agentId> (--text <内容> | --file <路径>) [--wait] [--timeout 秒] [--json]
                                  直接给某个 Agent 的分屏发消息（默认忙时返回 busy；确认 rollout 新轮次才算成功）
  status [p | p/v] [--json]       查看项目与版本详情（worktree、Agent bind、预热/下发阶段与存活状态）
  start / stop                    启动 / 停止 429 看护服务（launchd）
  config [path]                   查看或配置 workspace 目录（保存在 ~/.aiclirc 的 aw.workspace）
  doctor [--json]                 体检 workspace 与 aw 元数据、AGENTS.md、registry 是否一致

内部命令（由工具/会话自动调用）:
  pane                  记录当前 iTerm2 session UUID 与 tty
  bind                  手动绑定当前 Agent 会话到 agent（新会话通常已自动补绑，作为兜底；Codex 为 thread）
  bind-watch            后台轮询补绑新会话的会话 ID（task new / open / add 拉起后自动启动）
  check [--dry-run] [--json]   巡检在册 Agent（launchd 定时调用；巡检前会按 cwd 自动补绑）

只读命令加 --json 输出稳定 JSON（schemaVersion: 1，时间用 ISO-8601），供 Agent 解析；默认人类输出不变:
  cli aw task list [--all] --json
  cli aw status [p | p/v] --json
  cli aw project list --json
  cli aw doctor --json
  cli aw check --json
  cli aw task wait <p/v> --json        # 进度走 stderr，stdout 只输出最终结果对象
  cli aw task dispatch <p/v> <repoId> --brief <path> --wait --json
  cli aw message send <agentId> --text '...' --wait --json

示例:
  cli aw project init
  cli aw project add
  cli aw task new
  cli aw task list
  cli aw task list --json
  cli aw task done im-assistant/1.2.0
  cli aw task clean im-assistant/1.2.0
  cli aw status
  cli aw status im-assistant/1.2.0 --json
  cli aw start
  cli aw doctor --json
`;

const PROJECT_HELP = `aw project 子命令:
  init          新建项目（内置模板：AGENTS.md README.md common/ _template/ versions/）
  list [--json] 列出项目及登记的仓库（--json 输出稳定 JSON，供 Agent 解析）
  add           给项目登记仓库

示例:
  cli aw project init
  cli aw project add
  cli aw project list --json
`;

const TASK_HELP = `aw task 子命令:
  new                     新建版本：选项目 → 版本号 → 仓库与基线分支 → 目标 → 主/子 Agent runtime（可逐仓库覆盖）→ 是否推送新分支（默认是）；创建 worktree 并拉起分屏
  list [--all] [--json]   列出在册 Agent、父子关系与状态（--json 输出稳定 JSON）
  open [p/v]              重新拉起版本分屏（固定 main-top；旧任务自动补齐主 Agent；已 bind 的按保存的 runtime 恢复会话）
  add [p/v]               给已有版本追加仓库（选仓库与基线 → 是否推送新分支，默认是 → 建 worktree → 并入分屏）
  dispatch <p/v> <repoId> --brief <path> [--wait] [--timeout 秒] [--json]
                          主 Agent 下发任务（拷贝 brief 到 /tmp handoff、向子 Agent 发派发 prompt、记录 dispatch）
  done [p/v]              合并任务到基线、推送基线（可选）并清理 worktree/本地分支（远端任务分支保留）、注销 Agent；自动提交 workspace 文档（仅本地，不 push）
  clean [p/v]             救援命令：只清理 worktree（保留本地分支与版本文档）
  wait [p/v] [--json] [--require-all]
                          阻塞等待已 task dispatch 的子 Agent 结束（主 Agent 调用；--timeout 秒 --interval 秒；
                          --require-all 时存在未 dispatch 的子 Agent 立即告警并为 attention）

示例:
  cli aw task new
  cli aw task list --json
  cli aw task open im-assistant/1.2.0 --force
  cli aw task add im-assistant/1.2.0
  cli aw task done im-assistant/1.2.0
  cli aw task clean im-assistant/1.2.0
  cli aw task wait im-assistant/1.2.0 --timeout 1800 --json
  cli aw task dispatch im-assistant/1.2.0 api --brief ./brief.md --wait --json
`;

const MESSAGE_HELP = `aw message 子命令:
  send <agentId> (--text <内容> | --file <路径>) [--wait] [--timeout 秒] [--json]
      向指定 Agent 的 iTerm 分屏发送一条消息。
      默认 Agent 忙时立即返回 busy（不发送）；--wait 会等到安全空闲（awaiting_input / completed）再发。
      发送后必须确认 rollout 出现新轮次才算成功（sent）；否则返回 unconfirmed / send_failed / wait_timeout。

示例:
  cli aw message send im-assistant-1.2.0-main --text '请继续' --wait --json
  cli aw message send im-assistant-1.2.0-api --file /tmp/note.txt --json
`;

async function projectController(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (!action) {
    const { picked } = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'picked',
        message: '请选择 project 操作',
        choices: [
          { name: '1. init - 新建项目', value: 'init' },
          { name: '2. list - 列出项目', value: 'list' },
          { name: '3. add - 登记仓库', value: 'add' },
        ],
      },
    ]);
    return projectController([picked, ...rest]);
  }
  if (action === '--help' || action === '-h') {
    console.log(PROJECT_HELP);
    return;
  }
  switch (action) {
    case 'init':
      await projectInit();
      return;
    case 'list':
      await projectList(rest);
      return;
    case 'add':
      await projectAdd();
      return;
    default:
      console.log(`未知 project 子命令: ${action}\n`);
      console.log(PROJECT_HELP);
  }
}

async function taskController(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (!action) {
    const { picked } = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'picked',
        message: '请选择 task 操作',
        choices: [
          { name: '1. new - 新建版本并拉起分屏', value: 'new' },
          { name: '2. list - 查看在册 Agent', value: 'list' },
          { name: '3. open - 重新拉起版本分屏', value: 'open' },
          { name: '4. add - 追加仓库', value: 'add' },
          { name: '5. done - 合并并结束任务', value: 'done' },
          { name: '6. clean - 仅清理 worktree（救援）', value: 'clean' },
          { name: '7. dispatch - 主 Agent 下发任务给子 Agent', value: 'dispatch' },
          { name: '8. wait - 阻塞等待已下发的子 Agent', value: 'wait' },
        ],
      },
    ]);
    return taskController([picked, ...rest]);
  }
  if (action === '--help' || action === '-h') {
    console.log(TASK_HELP);
    return;
  }
  switch (action) {
    case 'new':
      await taskNew();
      return;
    case 'list':
      await taskList(rest);
      return;
    case 'open':
      await taskOpen(rest);
      return;
    case 'add':
      await taskAdd(rest);
      return;
    case 'dispatch':
      await taskDispatch(rest);
      return;
    case 'done':
      await taskDone(rest);
      return;
    case 'clean':
      await taskClean(rest);
      return;
    case 'wait':
      await taskWait(rest);
      return;
    default:
      console.log(`未知 task 子命令: ${action}\n`);
      console.log(TASK_HELP);
  }
}

async function messageController(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (!action) {
    const { picked } = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'picked',
        message: '请选择 message 操作',
        choices: [{ name: '1. send - 给 Agent 分屏发送消息', value: 'send' }],
      },
    ]);
    return messageController([String(picked), ...rest]);
  }
  if (action === '--help' || action === '-h') {
    console.log(MESSAGE_HELP);
    return;
  }
  switch (action) {
    case 'send':
      await messageSend(rest);
      return;
    default:
      console.log(`未知 message 子命令: ${action}\n`);
      console.log(MESSAGE_HELP);
  }
}

export default async function awController(args: string[] = []): Promise<void> {
  const [group, ...rest] = args;
  if (!group) {
    const { picked } = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'picked',
        message: '请选择 aw 类型',
        choices: [
          { name: '1. project - 项目与仓库', value: 'project' },
          { name: '2. task - 版本与 Agent 会话', value: 'task' },
          { name: '3. status - 查看项目与版本详情', value: 'status' },
          { name: '4. message - 给 Agent 发消息', value: 'message' },
          { name: '5. start - 启动看护服务', value: 'start' },
          { name: '6. stop - 停止看护服务', value: 'stop' },
          { name: '7. config - 配置 workspace', value: 'config' },
          { name: '8. doctor - 体检', value: 'doctor' },
        ],
      },
    ]);
    return awController([String(picked), ...rest]);
  }

  if (group === '--help' || group === '-h') {
    console.log(AW_HELP);
    return;
  }

  switch (group) {
    case 'project':
      await projectController(rest);
      return;
    case 'task':
      await taskController(rest);
      return;
    case 'start':
      await start();
      return;
    case 'stop':
      await stop();
      return;
    case 'config':
      await config(rest);
      return;
    case 'status':
      await status(rest);
      return;
    case 'message':
      await messageController(rest);
      return;
    case 'doctor':
      await doctor(rest);
      return;
    case 'pane':
      await pane(rest);
      return;
    case 'bind':
      await bind(rest);
      return;
    case 'bind-watch':
      await bindWatch(rest);
      return;
    case 'check':
      await check(rest);
      return;
    default:
      console.log(`未知 aw 子命令: ${group}\n`);
      console.log(AW_HELP);
  }
}
