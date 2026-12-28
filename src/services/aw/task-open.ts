import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { parseProjectEntries, syncProjectSectionsFile } from '../../utils/aw/agents';
import { reconcileLaunched } from '../../utils/aw/bind-auto';
import { spawnBindWatcher } from '../../utils/aw/bind-watch';
import { sendAgentMessage } from '../../utils/aw/communication';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { launchWithScript, newTabScriptFor } from '../../utils/aw/launch';
import { versionDir } from '../../utils/aw/paths';
import { runtimeLabel, taskMainRuntime, taskSubRuntime } from '../../utils/aw/runtimes';
import { loadRegistry, upsertAgent } from '../../utils/aw/store';
import {
  buildKickoffPrompt,
  buildTaskPlans,
  resolveTaskTarget,
  sectionKey,
  sectionsForRepoIds,
} from '../../utils/aw/task';
import { warmupAgents } from '../../utils/aw/warmup';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';
import { getWorktreeState } from '../../utils/aw/worktree';
import { getErrorMessage } from '../../utils/exec';

export default async function taskOpen(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional, flags } = parseArgs(args);
  const target = await resolveTaskTarget(workspace, positional);
  if (!target) return;
  const { project, task } = target;

  if (task.doneAt) {
    console.log(pc.yellow(`任务 ${project.id}/${task.version} 已完成，不能重新拉起。`));
    process.exitCode = 1;
    return;
  }

  const dir = versionDir(workspace, project.id, task.version);
  const agentsFile = path.join(dir, 'AGENTS.md');
  if (!fs.existsSync(agentsFile)) {
    console.log(pc.red(`✖ 版本目录缺少 AGENTS.md：${dir}`));
    process.exitCode = 1;
    return;
  }

  const registry = loadRegistry();
  const live = liveSessionUuids();
  const running = Object.values(registry.agents).filter(
    (agent) =>
      agent.project === project.id &&
      agent.version === task.version &&
      agent.sessionUuid &&
      (live ? live.has(agent.sessionUuid) : false),
  );
  if (running.length > 0) {
    if (!flags.force) {
      console.log(
        pc.yellow(
          `⚠ 当前已有 ${running.length} 个存活分屏；默认中止。确认要在新 tab 强制重新拉起请加 --force。`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    const { confirmed } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'confirmed',
        message: `已有 ${running.length} 个存活分屏，确认在新 tab 重新拉起（旧分屏不会自动关闭）？`,
        default: false,
      },
    ]);
    if (!confirmed) {
      console.log(pc.yellow('已取消。'));
      return;
    }
  }

  const repoById = new Map(project.repos.map((repo) => [repo.id, repo]));
  const planByRepoId = new Map((task.repoPlans ?? []).map((plan) => [plan.repoId, plan]));
  const legacy = !task.repoPlans || task.repoPlans.length === 0;
  const validRepoIds: string[] = [];
  const problems: string[] = [];

  for (const repoId of task.repos) {
    const repo = repoById.get(repoId);
    if (!repo) {
      problems.push(`${repoId}：项目里找不到该仓库登记`);
      continue;
    }
    if (legacy) {
      validRepoIds.push(repoId);
      continue;
    }
    const plan = planByRepoId.get(repoId);
    if (!plan) {
      problems.push(`${repoId}：缺少 worktree 记录`);
      continue;
    }
    if (plan.cleanedAt) {
      console.log(pc.dim(`跳过已清理的 worktree：${repoId}（${plan.worktreePath}）`));
      continue;
    }
    if (!fs.existsSync(plan.worktreePath)) {
      problems.push(`${repoId}：worktree 目录不存在：${plan.worktreePath}`);
      continue;
    }
    const state = getWorktreeState(plan.worktreePath);
    if (!state.isGit) {
      problems.push(`${repoId}：不是 git worktree：${plan.worktreePath}`);
      continue;
    }
    if (state.branch !== plan.branch) {
      problems.push(
        `${repoId}：worktree 分支是 ${state.branch || '(detached)'}，期望 ${plan.branch}`,
      );
      continue;
    }
    validRepoIds.push(repoId);
  }

  if (problems.length > 0) {
    console.log(pc.red('✖ 以下 worktree 校验未通过：'));
    for (const problem of problems) console.log(pc.red(`  - ${problem}`));
    process.exitCode = 1;
    return;
  }
  if (validRepoIds.length === 0) {
    console.log(pc.red('✖ 没有可用的 worktree（全部已清理或缺失），无法拉起会话。'));
    process.exitCode = 1;
    return;
  }
  if (legacy) {
    console.log(
      pc.yellow('⚠ 该版本创建于 worktree 机制之前（没有 worktree 记录），将使用仓库原目录启动。'),
    );
  }

  const entries = parseProjectEntries(fs.readFileSync(agentsFile, 'utf8'));
  const missingMain = !Object.values(entries).some((entry) => entry.role === 'main');
  const threadByKey: Record<string, string> = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.threadId) threadByKey[key] = entry.threadId;
  }
  for (const agent of Object.values(registry.agents)) {
    if (agent.project !== project.id || agent.version !== task.version) continue;
    const key = agent.role === 'main' ? 'main' : agent.repoId;
    if (agent.threadId && !threadByKey[key]) threadByKey[key] = agent.threadId;
  }

  // 恢复已保存的 runtime，不重新询问；旧任务缺字段按 codex。
  const runtimes = { main: taskMainRuntime(task), sub: taskSubRuntime(task) };
  const allSections = sectionsForRepoIds(project, task.repos, dir, task.repoPlans, runtimes);
  if (missingMain) {
    console.log(
      pc.yellow(
        '⚠ 检测到旧任务缺少主 Agent，将在新建 tab 中补齐；原有子 Agent 会尽量恢复 thread，旧分屏不会自动关闭。',
      ),
    );
  }
  syncProjectSectionsFile(
    agentsFile,
    allSections.map((section) => ({
      ...section,
      threadId: threadByKey[sectionKey(section)] ?? '',
    })),
    { pruneMissing: true },
  );

  const launchSections = allSections.filter(
    (section) => section.role === 'main' || validRepoIds.includes(section.repoId ?? ''),
  );
  const plans = buildTaskPlans(project, task.version, dir, launchSections, {
    threadIdByKey: threadByKey,
    newSession: Boolean(flags.new),
  });

  try {
    const result = await launchWithScript(plans, newTabScriptFor(plans));
    console.log(pc.green(`✔ 已在当前 iTerm 窗口新 tab 拉起 ${result.plans.length} 个分屏`));
    for (const plan of result.plans) {
      console.log(
        pc.dim(
          `  - ${plan.agentId}  runtime=${runtimeLabel(plan.runtime)}  session=${plan.sessionUuid}  ${plan.threadId ? `resume=${plan.threadId}` : '新会话'}`,
        ),
      );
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

    if (flags.new) {
      // --new 拉起的是全新空白会话：清掉旧的预热/下发记录，避免沿用旧上下文。
      for (const plan of result.plans) {
        const agent = loadRegistry().agents[plan.agentId];
        if (agent) upsertAgent({ ...agent, warmup: undefined, dispatch: undefined });
      }
    }

    // 新空白子 Agent 串行预热；恢复已有会话不重复预热。
    const newSubAgents = result.plans
      .filter((plan) => plan.role !== 'main' && !plan.threadId)
      .map((plan) => loadRegistry().agents[plan.agentId])
      .filter((agent): agent is NonNullable<typeof agent> => Boolean(agent));
    if (newSubAgents.length > 0) {
      console.log(pc.cyan('▶ 预热新会话子 Agent（只读 AGENTS.md / README，不开始实现）'));
      await warmupAgents({
        workspace,
        versionDir: dir,
        agents: newSubAgents,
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

    // 新会话的主 Agent 重新下发版本目标（恢复已有会话不重复发送）。
    const mainPlan = result.plans.find((plan) => plan.role === 'main');
    if (mainPlan && !mainPlan.threadId) {
      const mainAgent = loadRegistry().agents[mainPlan.agentId];
      if (mainAgent) {
        const kickoff = await sendAgentMessage(
          mainAgent,
          buildKickoffPrompt(project.id, task.version, task.description),
          {
            waitForIdle: true,
            workspace,
            onProgress: (message) => console.log(pc.dim(`  ${message}`)),
          },
        );
        if (kickoff.status === 'sent') {
          console.log(
            pc.green('✔ 已把版本目标作为第一条消息发给主 Agent，主 Agent 会自行拆分调度'),
          );
        } else {
          console.log(
            pc.yellow(`⚠ 未自动下发版本目标（${kickoff.message}）：请在该分屏手动输入需求开始对话`),
          );
        }
      }
    }

    // 预热/下发后仍未绑定会话 ID 的新会话：后台监听补绑。
    const stillUnbound = Object.values(loadRegistry().agents).filter(
      (agent) => agent.project === project.id && agent.version === task.version && !agent.threadId,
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
    process.exitCode = 1;
  }
}
