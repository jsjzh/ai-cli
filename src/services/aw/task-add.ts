import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { agentIdFor, parseProjectEntries, syncProjectSectionsFile } from '../../utils/aw/agents';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { launchWithScript, newTabScriptFor, splitScriptFor } from '../../utils/aw/launch';
import { versionDir } from '../../utils/aw/paths';
import { loadRegistry, saveProjectRecord } from '../../utils/aw/store';
import {
  buildTaskPlans,
  resolveTaskTarget,
  sectionKey,
  sectionsForRepoIds,
} from '../../utils/aw/task';
import { REPO_ROLE_LABELS } from '../../utils/aw/types';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

export default async function taskAdd(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional } = parseArgs(args);
  const target = await resolveTaskTarget(workspace, positional);
  if (!target) return;
  const { project, task } = target;

  const candidates = project.repos.filter((repo) => !task.repos.includes(repo.id));
  if (candidates.length === 0) {
    console.log(pc.yellow('该版本已经包含项目里登记的全部仓库。'));
    return;
  }

  const { picked } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'picked',
      message: '选择要加入本版本的仓库',
      pageSize: 10,
      choices: candidates.map((repo) => ({
        name: `${repo.id}（${REPO_ROLE_LABELS[repo.role]}）`,
        value: repo.id,
      })),
      validate: (selected: string[]) => (selected.length > 0 ? true : '至少选择一个仓库'),
    },
  ]);
  const newRepoIds = picked as string[];

  const dir = versionDir(workspace, project.id, task.version);
  const agentsFile = path.join(dir, 'AGENTS.md');
  if (!fs.existsSync(agentsFile)) {
    console.log(pc.red(`✖ 版本目录缺少 AGENTS.md：${dir}`));
    process.exitCode = 1;
    return;
  }

  const entries = parseProjectEntries(fs.readFileSync(agentsFile, 'utf8'));
  const threadByKey: Record<string, string> = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.threadId) threadByKey[key] = entry.threadId;
  }
  const registry = loadRegistry();
  for (const agent of Object.values(registry.agents)) {
    if (agent.project !== project.id || agent.version !== task.version) continue;
    const key = agent.role === 'main' ? 'main' : agent.repoId;
    if (agent.threadId && !threadByKey[key]) threadByKey[key] = agent.threadId;
  }

  const allRepoIds = [...task.repos, ...newRepoIds];

  try {
    if (task.repos.length <= 1) {
      // 单仓库升级为多仓库：在新建 tab 里重建 main-top（旧 tab 保持不动）
      const sections = sectionsForRepoIds(project, allRepoIds, dir);
      syncProjectSectionsFile(
        agentsFile,
        sections.map((s) => ({ ...s, threadId: threadByKey[sectionKey(s)] ?? '' })),
        { pruneMissing: true },
      );
      const plans = buildTaskPlans(project, task.version, dir, sections, {
        threadIdByKey: threadByKey,
        isMultiRepo: true,
      });
      const result = await launchWithScript(plans, newTabScriptFor(plans));
      task.repos = allRepoIds;
      saveProjectRecord(workspace, project);
      console.log(
        pc.green(`✔ 已升级为多仓库版本，并在新 tab 中拉起 ${result.plans.length} 个分屏`),
      );
      for (const plan of result.plans) {
        console.log(pc.dim(`  - ${plan.agentId}  session=${plan.sessionUuid}`));
      }
      console.log(pc.dim('旧 tab 的分屏不会自动关闭；新拉起的会话需要重新 bind。'));
      return;
    }

    // 已有 main：在 main 所在 tab 里追加分屏
    const mainId = agentIdFor(project.id, task.version, 'main');
    const mainAgent = registry.agents[mainId];
    const live = liveSessionUuids();
    if (!mainAgent || !mainAgent.sessionUuid || !live?.has(mainAgent.sessionUuid)) {
      console.log(
        pc.red('✖ 找不到存活的主 Agent 分屏；请先执行 cli aw task open 重新拉起后再 add。'),
      );
      process.exitCode = 1;
      return;
    }

    const newSections = sectionsForRepoIds(project, newRepoIds, dir).filter(
      (s) => s.role !== 'main',
    );
    syncProjectSectionsFile(
      agentsFile,
      newSections.map((s) => ({ ...s, threadId: threadByKey[sectionKey(s)] ?? '' })),
      {},
    );

    for (const section of newSections) {
      const plans = buildTaskPlans(project, task.version, dir, [section], {
        threadIdByKey: threadByKey,
        isMultiRepo: true,
      });
      const result = await launchWithScript([plans[0]], splitScriptFor(mainAgent.sessionUuid));
      console.log(
        pc.green(`✔ 已并入 ${result.plans[0].agentId}  session=${result.plans[0].sessionUuid}`),
      );
      console.log(pc.dim(`  请在该 Codex 会话里执行：cli aw bind --id ${result.plans[0].agentId}`));
    }

    task.repos = allRepoIds;
    saveProjectRecord(workspace, project);
  } catch (error) {
    console.log(
      pc.red(`✖ 追加仓库失败：${error instanceof Error ? error.message : String(error)}`),
    );
    process.exitCode = 1;
  }
}
