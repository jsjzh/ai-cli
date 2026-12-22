import fs from 'fs';
import path from 'path';
import pc from 'picocolors';
import { parseProjectEntries, syncProjectSectionsFile } from '../../utils/aw/agents';
import { liveSessionUuids } from '../../utils/aw/iterm';
import { isWatchdogLoaded } from '../../utils/aw/launchd';
import { launchWithScript, newTabScriptFor } from '../../utils/aw/launch';
import { versionDir } from '../../utils/aw/paths';
import { loadRegistry } from '../../utils/aw/store';
import {
  buildTaskPlans,
  resolveTaskTarget,
  sectionKey,
  sectionsForRepoIds,
} from '../../utils/aw/task';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

export default async function taskOpen(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional, flags } = parseArgs(args);
  const target = await resolveTaskTarget(workspace, positional);
  if (!target) return;
  const { project, task } = target;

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

  const sections = sectionsForRepoIds(project, task.repos, dir);
  const isMultiRepo = task.repos.length > 1;
  syncProjectSectionsFile(
    agentsFile,
    sections.map((s) => ({ ...s, threadId: threadByKey[sectionKey(s)] ?? '' })),
    { pruneMissing: true },
  );

  const plans = buildTaskPlans(project, task.version, dir, sections, {
    threadIdByKey: threadByKey,
    isMultiRepo,
    newSession: Boolean(flags.new),
  });

  const live = liveSessionUuids();
  const running = Object.values(registry.agents).filter(
    (a) =>
      a.project === project.id &&
      a.version === task.version &&
      a.sessionUuid &&
      (live ? live.has(a.sessionUuid) : false),
  );
  if (running.length > 0) {
    console.log(
      pc.yellow(
        `⚠ 当前已有 ${running.length} 个存活分屏；本次会在新 tab 重新拉起（旧分屏不会自动关闭）。`,
      ),
    );
  }

  try {
    const result = await launchWithScript(plans, newTabScriptFor(plans));
    console.log(pc.green(`✔ 已在当前 iTerm 窗口新 tab 拉起 ${result.plans.length} 个分屏`));
    for (const plan of result.plans) {
      console.log(
        pc.dim(
          `  - ${plan.agentId}  session=${plan.sessionUuid}  ${plan.threadId ? `resume=${plan.threadId}` : '新会话'}`,
        ),
      );
    }
    if (result.pending.length > 0) {
      console.log(
        pc.yellow(`⚠ 以下分屏未在超时时间内检测到 codex 进程：${result.pending.join(', ')}`),
      );
    }
    console.log(pc.cyan('\n未 bind 的会话请在对应 Codex 里执行一次：'));
    for (const plan of result.plans) {
      if (!plan.threadId) console.log(`  cli aw bind --id ${plan.agentId}`);
    }
    if (!isWatchdogLoaded()) {
      console.log(pc.dim('\n看护服务尚未启动，需要 429 自动续跑时执行：cli aw start'));
    }
  } catch (error) {
    console.log(
      pc.red(`✖ 启动 iTerm 分屏失败：${error instanceof Error ? error.message : String(error)}`),
    );
    process.exitCode = 1;
  }
}
