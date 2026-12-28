import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { agentIdFor, parseProjectEntries, syncProjectSectionsFile } from '../../utils/aw/agents';
import { reconcileLaunched } from '../../utils/aw/bind-auto';
import { spawnBindWatcher } from '../../utils/aw/bind-watch';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { launchWithScript, splitScriptFor } from '../../utils/aw/launch';
import { versionDir } from '../../utils/aw/paths';
import { chooseRepoRuntimes } from '../../utils/aw/runtime-prompt';
import { runtimeLabel, taskMainRuntime, taskSubRuntime } from '../../utils/aw/runtimes';
import { warmupAgent } from '../../utils/aw/warmup';
import { loadRegistry, saveProjectRecord } from '../../utils/aw/store';
import {
  buildTaskPlans,
  resolveTaskTarget,
  sectionKey,
  sectionsForRepoIds,
} from '../../utils/aw/task';
import { REPO_ROLE_LABELS, RepoPlan } from '../../utils/aw/types';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';
import {
  baselineBranchPickerChoices,
  buildRepoPlan,
  createWorktreesAtomically,
  getCurrentBranch,
  getWorktreeState,
  listLocalBranches,
  pushBranch,
  rollbackWorktrees,
  validateWorktreePlan,
} from '../../utils/aw/worktree';
import { getErrorMessage } from '../../utils/exec';

export default async function taskAdd(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional } = parseArgs(args);
  const target = await resolveTaskTarget(workspace, positional);
  if (!target) return;
  const { project, task } = target;

  if (task.doneAt) {
    console.log(pc.yellow(`任务 ${project.id}/${task.version} 已完成，不能再追加仓库。`));
    process.exitCode = 1;
    return;
  }

  if (!task.repoPlans || task.repoPlans.length === 0) {
    console.log(
      pc.yellow(
        '该版本创建于 worktree 机制之前（没有 worktree 记录），无法追加仓库；请用 cli aw task new 新建版本。',
      ),
    );
    process.exitCode = 1;
    return;
  }

  const candidates = project.repos.filter((repo) => !task.repos.includes(repo.id));
  if (candidates.length === 0) {
    console.log(pc.yellow('该版本已经包含项目里登记的全部仓库。'));
    return;
  }

  const registry = loadRegistry();
  const live = liveSessionUuids();
  const mainId = agentIdFor(project.id, task.version, 'main');
  const mainAgent = registry.agents[mainId];
  if (!mainAgent || !mainAgent.sessionUuid || !live?.has(mainAgent.sessionUuid)) {
    console.log(
      pc.red(
        `✖ 找不到存活的主 Agent 分屏；旧任务请先执行 cli aw task open ${project.id}/${task.version} 补齐后再 add。`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const mainAgentSessionUuid = mainAgent.sessionUuid;

  const { picked } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'picked',
      message: '选择要加入本版本的仓库',
      pageSize: 10,
      choices: candidates.map((repo) => ({
        name: `${repo.id}（${REPO_ROLE_LABELS[repo.role]}，默认分支 ${repo.defaultBranch || '-'}）`,
        value: repo.id,
      })),
      validate: (selected: string[]) => (selected.length > 0 ? true : '至少选择一个仓库'),
    },
  ]);
  const newRepoIds = picked as string[];
  const repoById = new Map(project.repos.map((repo) => [repo.id, repo]));
  // 继承任务的子 Agent 默认 runtime；新仓库可单独覆盖。
  const runtimes = { main: taskMainRuntime(task), sub: taskSubRuntime(task) };
  const runtimeByRepo = await chooseRepoRuntimes(newRepoIds, runtimes.sub);

  const baselineByRepo = new Map<string, string>();
  for (const repoId of newRepoIds) {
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

  const dir = versionDir(workspace, project.id, task.version);
  const agentsFile = path.join(dir, 'AGENTS.md');
  if (!fs.existsSync(agentsFile)) {
    console.log(pc.red(`✖ 版本目录缺少 AGENTS.md：${dir}`));
    process.exitCode = 1;
    return;
  }

  const newPlans: RepoPlan[] = newRepoIds.map((repoId) => {
    const plan = buildRepoPlan(
      repoById.get(repoId)!,
      project.id,
      task.version,
      baselineByRepo.get(repoId)!,
    );
    const override = runtimeByRepo[repoId];
    return override ? { ...plan, runtime: override } : plan;
  });
  const problems: string[] = [];
  for (const plan of newPlans) {
    const repo = repoById.get(plan.repoId)!;
    for (const error of validateWorktreePlan(repo, project.id, task.version, plan.baselineBranch)) {
      problems.push(`${plan.repoId}：${error}`);
    }
  }
  if (task.repos.length <= 1) {
    for (const plan of task.repoPlans ?? []) {
      if (plan.cleanedAt) continue;
      const state = getWorktreeState(plan.worktreePath);
      if (!state.exists) {
        problems.push(`${plan.repoId}：已有 worktree 不存在：${plan.worktreePath}`);
      } else if (state.branch !== plan.branch) {
        problems.push(
          `${plan.repoId}：已有 worktree 分支 ${state.branch || '(detached)'} 与任务分支 ${plan.branch} 不一致`,
        );
      }
    }
  }
  if (problems.length > 0) {
    console.log(pc.red('✖ 以下 worktree 校验未通过：'));
    for (const problem of problems) console.log(pc.red(`  - ${problem}`));
    process.exitCode = 1;
    return;
  }

  console.log(pc.cyan('\n即将为版本追加以下 worktree：'));
  for (const plan of newPlans) {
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
        ? '确认创建 worktree、推送新分支并把仓库加入该版本？'
        : '确认创建 worktree 并把仓库加入该版本（不推送新分支）？',
      default: true,
    },
  ]);
  if (!confirmed) {
    console.log(pc.yellow('已取消。'));
    return;
  }

  const entries = parseProjectEntries(fs.readFileSync(agentsFile, 'utf8'));
  const threadByKey: Record<string, string> = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.threadId) threadByKey[key] = entry.threadId;
  }
  for (const agent of Object.values(registry.agents)) {
    if (agent.project !== project.id || agent.version !== task.version) continue;
    const key = agent.role === 'main' ? 'main' : agent.repoId;
    if (agent.threadId && !threadByKey[key]) threadByKey[key] = agent.threadId;
  }

  const repos = new Map(project.repos.map((repo) => [repo.id, repo]));
  const beforeAgentsText = fs.readFileSync(agentsFile, 'utf8');
  const beforeRepos = [...task.repos];
  const beforeRepoPlans = task.repoPlans ? [...task.repoPlans] : undefined;
  const allRepoIds = [...task.repos, ...newRepoIds];
  const allPlans = [...(task.repoPlans ?? []), ...newPlans];

  let created = false;
  try {
    createWorktreesAtomically(repos, newPlans);
    created = true;
    const sections = sectionsForRepoIds(project, allRepoIds, dir, allPlans, runtimes);
    syncProjectSectionsFile(
      agentsFile,
      sections.map((section) => ({
        ...section,
        threadId: threadByKey[sectionKey(section)] ?? '',
      })),
      { pruneMissing: true },
    );
    task.repos = allRepoIds;
    task.repoPlans = allPlans;
    saveProjectRecord(workspace, project);
  } catch (error) {
    task.repos = beforeRepos;
    task.repoPlans = beforeRepoPlans;
    const rollbackErrors = created ? rollbackWorktrees(repos, newPlans) : [];
    try {
      fs.writeFileSync(agentsFile, beforeAgentsText, 'utf8');
    } catch {
      // 回滚文档失败时保留原错误
    }
    console.log(pc.red(`✖ 追加仓库失败：${getErrorMessage(error)}`));
    if (rollbackErrors.length > 0) {
      console.log(pc.red(`  worktree 回滚异常：${rollbackErrors.join('；')}`));
    }
    process.exitCode = 1;
    return;
  }

  if (pushNewBranches) {
    for (const plan of newPlans) {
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

  // 已有 main：在 main 所在 tab 里追加分屏
  const newSections = sectionsForRepoIds(project, newRepoIds, dir, newPlans, runtimes).filter(
    (section) => section.role !== 'main',
  );
  try {
    for (const section of newSections) {
      const [plan] = buildTaskPlans(project, task.version, dir, [section], {
        threadIdByKey: threadByKey,
      });
      const result = await launchWithScript([plan], splitScriptFor(mainAgentSessionUuid));
      console.log(
        pc.green(
          `✔ 已并入 ${result.plans[0].agentId}  runtime=${result.plans[0].runtime}  session=${result.plans[0].sessionUuid}`,
        ),
      );
      const { bound, unbound } = reconcileLaunched(
        { workspace, liveSessions: liveSessionUuids() },
        result.plans,
      );
      if (bound.length > 0) {
        console.log(pc.green(`✔ 已自动绑定 ${bound[0].agentId} → ${bound[0].threadId}`));
      }
      if (unbound.length > 0) {
        const watching = spawnBindWatcher();
        console.log(
          pc.dim(
            watching
              ? '  新会话发送第一条消息后会自动补绑（后台监听已启动）。'
              : '  新会话发送第一条消息后，执行 cli aw task list 会自动补绑。',
          ),
        );
      }
      // 新增仓库是新空白子 Agent：只读约定文档预热一次，不开始实现。
      if (!plan.threadId) {
        const agent = loadRegistry().agents[result.plans[0].agentId];
        if (agent) {
          console.log(
            pc.cyan(`▶ 预热子 Agent ${agent.agentId}（只读 AGENTS.md / README，不开始实现）`),
          );
          const warmupResult = await warmupAgent({
            workspace,
            versionDir: dir,
            agent,
            isNewSession: true,
            onProgress: (message) => console.log(pc.dim(`  ${message}`)),
          });
          if (warmupResult.outcome === 'sent') {
            console.log(pc.green(`✔ ${agent.agentId} 预热消息已送达`));
          } else if (warmupResult.outcome === 'failed') {
            console.log(pc.yellow(`⚠ ${agent.agentId} 预热失败：${warmupResult.detail}`));
          }
        }
      }
    }
  } catch (error) {
    console.log(pc.red(`✖ 启动 iTerm 分屏失败：${getErrorMessage(error)}`));
    console.log(
      pc.yellow(
        `任务与 worktree 已保留，可稍后执行 cli aw task open ${project.id}/${task.version} 重新拉起。`,
      ),
    );
    process.exitCode = 1;
  }
}
