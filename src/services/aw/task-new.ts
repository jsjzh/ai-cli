import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { agentIdFor, syncProjectSectionsFile } from '../../utils/aw/agents';
import { reconcileLaunched } from '../../utils/aw/bind-auto';
import { spawnBindWatcher } from '../../utils/aw/bind-watch';
import { sendAgentMessage } from '../../utils/aw/communication';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { launchWithScript, newTabScriptFor } from '../../utils/aw/launch';
import { versionDir } from '../../utils/aw/paths';
import {
  isoNow,
  listProjectRecords,
  loadProjectRecord,
  loadRegistry,
  saveProjectRecord,
} from '../../utils/aw/store';
import {
  buildKickoffPrompt,
  buildTaskPlans,
  recentTaskVersions,
  sectionsForRepoIds,
} from '../../utils/aw/task';
import { bootstrapVersionDir } from '../../utils/aw/templates';
import { warmupAgents } from '../../utils/aw/warmup';
import { chooseRepoRuntimes, chooseRuntimes } from '../../utils/aw/runtime-prompt';
import { runtimeLabel } from '../../utils/aw/runtimes';
import { truncateLabel } from '../../utils/aw/text';
import { REPO_ROLE_LABELS, RepoPlan } from '../../utils/aw/types';
import { isValidVersion, requireWorkspace } from '../../utils/aw/workspace';
import {
  baselineBranchPickerChoices,
  buildRepoPlan,
  createWorktreesAtomically,
  getCurrentBranch,
  listLocalBranches,
  pushBranch,
  rollbackWorktrees,
  validateWorktreePlan,
} from '../../utils/aw/worktree';
import { getErrorMessage } from '../../utils/exec';

function projectChoice(project: { id: string; displayName: string; description: string }): {
  name: string;
  value: string;
  short: string;
} {
  const label =
    project.displayName && project.displayName !== project.id
      ? `${project.displayName} (${project.id})`
      : project.id;
  return {
    name: truncateLabel(`${label} - ${project.description}`),
    value: project.id,
    short: project.displayName || project.id,
  };
}

export default async function taskNew(): Promise<void> {
  const workspace = await requireWorkspace();
  const projects = listProjectRecords(workspace);
  if (projects.length === 0) {
    console.log(pc.yellow('还没有项目，先执行 cli aw project init 和 cli aw project add。'));
    return;
  }

  const { projectId } = await inquirer.prompt([
    {
      type: 'search-list',
      name: 'projectId',
      message: '选择项目',
      choices: projects.map(projectChoice),
    },
  ]);
  const project = loadProjectRecord(workspace, String(projectId));
  if (!project) {
    console.log(pc.red(`✖ 找不到项目记录：${projectId}`));
    process.exitCode = 1;
    return;
  }
  if (project.repos.length === 0) {
    console.log(pc.yellow('该项目还没有登记仓库，先执行 cli aw project add。'));
    return;
  }

  const recentVersions = recentTaskVersions(project);
  const versionMessage =
    recentVersions.length > 0
      ? `版本号（最近：${recentVersions.join(' / ')}）`
      : '版本号（如 1.2.1 或 1.2.1-0）';
  const { version } = await inquirer.prompt([
    {
      type: 'input',
      name: 'version',
      message: versionMessage,
      validate: (input: string) => {
        const value = input.trim();
        if (!isValidVersion(value)) return '版本号格式不对，应形如 1.2.1 或 1.2.1-0';
        if (project.tasks.some((t) => t.version === value))
          return `版本 ${value} 已存在，请重新输入`;
        if (fs.existsSync(versionDir(workspace, project.id, value))) {
          return `版本目录 ${value} 已存在，请重新输入`;
        }
        return true;
      },
    },
  ]);
  const versionValue = String(version).trim();

  const { repoIds } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'repoIds',
      message: '选择本版本参与的仓库',
      pageSize: 10,
      choices: project.repos.map((repo) => ({
        name: `${repo.id}（${REPO_ROLE_LABELS[repo.role]}，默认分支 ${repo.defaultBranch || '-'}）`,
        value: repo.id,
        checked: true,
      })),
      validate: (selected: string[]) => (selected.length > 0 ? true : '至少选择一个仓库'),
    },
  ]);
  const selectedRepoIds = repoIds as string[];
  const repoById = new Map(project.repos.map((repo) => [repo.id, repo]));

  const baselineByRepo = new Map<string, string>();
  for (const repoId of selectedRepoIds) {
    const repo = repoById.get(repoId);
    if (!repo) {
      console.log(pc.red(`✖ 找不到仓库登记：${repoId}`));
      process.exitCode = 1;
      return;
    }
    if (!fs.existsSync(repo.path)) {
      console.log(pc.red(`✖ 仓库目录不存在：${repo.path}`));
      process.exitCode = 1;
      return;
    }
    const branches = listLocalBranches(repo.path);
    if (branches.length === 0) {
      console.log(pc.red(`✖ 仓库没有本地分支，无法创建 worktree：${repo.path}`));
      process.exitCode = 1;
      return;
    }
    const current = getCurrentBranch(repo.path);
    const baselineChoices = baselineBranchPickerChoices(branches, repo.defaultBranch, current);
    if (baselineChoices.length === 0) {
      console.log(
        pc.red(
          `✖ 仓库只有 main/master 分支，不能作为任务基线；请先创建 stable 或 develop 分支：${repo.path}`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    const { baseline } = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'baseline',
        message: `${repo.id}：选择基线分支（worktree 从此分支创建，不能使用 main/master）`,
        choices: baselineChoices,
      },
    ]);
    baselineByRepo.set(repoId, String(baseline));
  }

  const { description } = await inquirer.prompt([
    {
      type: 'input',
      name: 'description',
      message: '这次版本要做什么（写入 README / aw 记录，并作为主 Agent 的第一条消息）',
      validate: (input: string) => (input.trim() ? true : '不能为空'),
    },
  ]);
  const descriptionValue = String(description).trim();

  const runtimes = await chooseRuntimes();
  const runtimeByRepo = await chooseRepoRuntimes(selectedRepoIds, runtimes.sub);

  const repoPlans: RepoPlan[] = selectedRepoIds.map((repoId) => {
    const plan = buildRepoPlan(
      repoById.get(repoId)!,
      project.id,
      versionValue,
      baselineByRepo.get(repoId)!,
    );
    const override = runtimeByRepo[repoId];
    return override ? { ...plan, runtime: override } : plan;
  });

  const problems: string[] = [];
  for (const plan of repoPlans) {
    const repo = repoById.get(plan.repoId)!;
    for (const error of validateWorktreePlan(repo, project.id, versionValue, plan.baselineBranch)) {
      problems.push(`${plan.repoId}：${error}`);
    }
  }
  if (problems.length > 0) {
    console.log(pc.red('✖ 以下 worktree 校验未通过：'));
    for (const problem of problems) console.log(pc.red(`  - ${problem}`));
    process.exitCode = 1;
    return;
  }

  console.log(pc.cyan('\n即将创建以下 worktree：'));
  console.log(
    pc.dim(
      `  主 Agent runtime：${runtimeLabel(runtimes.main)}，子 Agent 默认 runtime：${runtimeLabel(runtimes.sub)}`,
    ),
  );
  for (const plan of repoPlans) {
    console.log(
      `  - ${plan.repoId}  ${plan.baselineBranch} → ${plan.branch}  [${runtimeLabel(plan.runtime ?? runtimes.sub)}]`,
    );
    console.log(pc.dim(`    ${plan.worktreePath}`));
  }
  const { pushNewBranches } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'pushNewBranches',
      message: '是否把新分支推送到远端？',
      default: true,
    },
  ]);

  const { confirmed } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'confirmed',
      message: pushNewBranches
        ? '确认创建 worktree、推送新分支并初始化版本？'
        : '确认创建 worktree 并初始化版本（不推送新分支）？',
      default: true,
    },
  ]);
  if (!confirmed) {
    console.log(pc.yellow('已取消。'));
    return;
  }

  const dir = versionDir(workspace, project.id, versionValue);
  const dirExisted = fs.existsSync(dir);
  const repos = new Map(project.repos.map((repo) => [repo.id, repo]));
  let created = false;
  try {
    createWorktreesAtomically(repos, repoPlans);
    created = true;
    bootstrapVersionDir(workspace, project.id, versionValue, descriptionValue, project.displayName);
    const sections = sectionsForRepoIds(project, selectedRepoIds, dir, repoPlans, runtimes);
    syncProjectSectionsFile(path.join(dir, 'AGENTS.md'), sections, { pruneMissing: true });
    project.tasks.push({
      version: versionValue,
      description: descriptionValue,
      repos: selectedRepoIds,
      mainRuntime: runtimes.main,
      subRuntime: runtimes.sub,
      createdAt: isoNow(),
      repoPlans,
    });
    saveProjectRecord(workspace, project);
  } catch (error) {
    const rollbackErrors = created ? rollbackWorktrees(repos, repoPlans) : [];
    if (!dirExisted && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log(pc.red(`✖ 创建任务失败：${getErrorMessage(error)}`));
    if (rollbackErrors.length > 0) {
      console.log(pc.red(`  worktree 回滚异常：${rollbackErrors.join('；')}`));
    }
    process.exitCode = 1;
    return;
  }

  console.log(pc.cyan(`▶ 版本目录已就绪：${dir}`));
  for (const plan of repoPlans) {
    console.log(pc.dim(`  - ${plan.repoId}  ${plan.worktreePath}`));
  }

  if (pushNewBranches) {
    for (const plan of repoPlans) {
      const repo = repoById.get(plan.repoId)!;
      try {
        const pushed = pushBranch(repo.path, plan.branch);
        console.log(pc.green(`✔ 已推送新分支 ${pushed.branch} → ${pushed.remote}`));
      } catch (error) {
        console.log(
          pc.yellow(
            `⚠ 推送新分支失败（${plan.repoId}）：${getErrorMessage(error)}（可稍后手动 git push）`,
          ),
        );
      }
    }
  }

  const sections = sectionsForRepoIds(project, selectedRepoIds, dir, repoPlans, runtimes);
  const plans = buildTaskPlans(project, versionValue, dir, sections);
  try {
    const result = await launchWithScript(plans, newTabScriptFor(plans));
    console.log(pc.green(`✔ 已在当前 iTerm 窗口新 tab 拉起 ${result.plans.length} 个分屏`));
    for (const plan of result.plans) {
      console.log(pc.dim(`  - ${plan.agentId}  session=${plan.sessionUuid}  cwd=${plan.cwd}`));
    }
    if (result.pending.length > 0) {
      console.log(
        pc.yellow(`⚠ 以下分屏未在超时时间内检测到对应 runtime 进程：${result.pending.join(', ')}`),
      );
    }
    const { bound } = reconcileLaunched(
      { workspace, liveSessions: liveSessionUuids() },
      result.plans,
    );
    if (bound.length > 0) {
      console.log(pc.green(`✔ 已自动绑定 ${bound.length} 个 Agent 会话`));
      for (const item of bound) console.log(pc.dim(`  - ${item.agentId} → ${item.threadId}`));
    }

    // 新空白子 Agent 串行预热：只读约定文档，不开始实现；失败只告警，不阻断任务创建。
    const subAgents = Object.values(loadRegistry().agents)
      .filter(
        (agent) =>
          agent.project === project.id && agent.version === versionValue && agent.role !== 'main',
      )
      .sort((a, b) => a.agentId.localeCompare(b.agentId));
    if (subAgents.length > 0) {
      console.log(pc.cyan('▶ 预热子 Agent（只读 AGENTS.md / README，不开始实现）'));
      await warmupAgents({
        workspace,
        versionDir: dir,
        agents: subAgents,
        isNewSession: () => true,
        onProgress: (message) => console.log(pc.dim(`  ${message}`)),
        onResult: (warmupResult) => {
          if (warmupResult.outcome === 'sent') {
            console.log(pc.green(`✔ ${warmupResult.agentId} 预热消息已送达`));
          } else if (warmupResult.outcome === 'failed') {
            console.log(pc.yellow(`⚠ ${warmupResult.agentId} 预热失败：${warmupResult.detail}`));
          } else {
            console.log(pc.dim(`  - ${warmupResult.agentId} 跳过预热：${warmupResult.detail}`));
          }
        },
      });
    }

    // 把版本目标作为第一条消息发给主 Agent（等 TUI 就绪并确认进入新轮次）。
    const mainAgent = loadRegistry().agents[agentIdFor(project.id, versionValue, 'main')];
    if (mainAgent) {
      const kickoff = await sendAgentMessage(
        mainAgent,
        buildKickoffPrompt(project.id, versionValue, descriptionValue),
        {
          waitForIdle: true,
          workspace,
          onProgress: (message) => console.log(pc.dim(`  ${message}`)),
        },
      );
      if (kickoff.status === 'sent') {
        console.log(pc.green('✔ 已把版本目标作为第一条消息发给主 Agent，主 Agent 会自行拆分调度'));
      } else {
        console.log(
          pc.yellow(`⚠ 未自动下发版本目标（${kickoff.message}）：请在该分屏手动输入需求开始对话`),
        );
      }
    }

    // 预热后仍未绑定会话 ID 的新会话：后台监听补绑。
    const stillUnbound = Object.values(loadRegistry().agents).filter(
      (agent) => agent.project === project.id && agent.version === versionValue && !agent.threadId,
    );
    if (stillUnbound.length > 0) {
      const watching = spawnBindWatcher();
      console.log(
        pc.dim(
          watching
            ? '\n仍有新会话尚未绑定会话 ID：后台监听已启动，绑定后自动生效（无需手动 bind）。'
            : '\n仍有新会话尚未绑定会话 ID：稍后执行 cli aw task list 会自动补绑；也可 cli aw bind 兜底。',
        ),
      );
    }
    if (!isWatchdogLoaded()) {
      console.log(pc.dim('\n看护服务尚未启动，需要 429 自动续跑时执行：cli aw start'));
    }
  } catch (error) {
    console.log(pc.red(`✖ 启动 iTerm 分屏失败：${getErrorMessage(error)}`));
    console.log(
      pc.yellow(
        `任务与 worktree 已保留，可稍后执行 cli aw task open ${project.id}/${versionValue} 重新拉起。`,
      ),
    );
    process.exitCode = 1;
  }
}
