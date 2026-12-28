import fs from 'fs';
import path from 'path';
import inquirer from 'inquirer';
import pc from 'picocolors';
import { ProjectEntry, SectionEntry, agentIdFor, parseProjectEntries } from './agents';
import { LaunchPlan, buildPlan } from './launch';
import { listProjectRecords, loadProjectRecord } from './store';
import { ProjectRecord, RepoPlan, TaskRecord } from './types';
import { versionDir } from './paths';
import { normalizeRuntimeId } from './runtimes';
import { truncateLabel } from './text';

export interface TaskContext {
  project: ProjectRecord;
  task: TaskRecord;
  versionDir: string;
  entries: Record<string, ProjectEntry>;
}

export function recentTaskVersions(project: ProjectRecord, limit = 3): string[] {
  return project.tasks
    .map((task, index) => ({ version: task.version, createdAt: task.createdAt || '', index }))
    .sort((a, b) => {
      if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
      return b.index - a.index;
    })
    .slice(0, limit)
    .map((item) => item.version);
}

export function resolveTaskContext(
  workspace: string,
  projectId: string,
  version: string,
): TaskContext | null {
  const project = loadProjectRecord(workspace, projectId);
  if (!project) return null;
  const task = project.tasks.find((t) => t.version === version);
  if (!task) return null;
  const dir = versionDir(workspace, projectId, version);
  return { project, task, versionDir: dir, entries: {} };
}

export function readTaskEntries(versionPath: string): Record<string, ProjectEntry> {
  const agentsFile = path.join(versionPath, 'AGENTS.md');
  if (!fs.existsSync(agentsFile)) return {};
  return parseProjectEntries(fs.readFileSync(agentsFile, 'utf8'));
}

export function sectionKey(entry: { role: string; repoId?: string }): string {
  return entry.repoId || entry.role;
}

/** 根据项目记录里的仓库与版本目录生成本次的 agent 小节（始终含 main）。 */
export function sectionsForRepoIds(
  project: ProjectRecord,
  repoIds: string[],
  versionPath: string,
  repoPlans?: RepoPlan[],
  runtimes: { main?: string; sub?: string } = {},
): SectionEntry[] {
  const sections: SectionEntry[] = [
    { role: 'main', repoId: '', cwd: versionPath, runtime: normalizeRuntimeId(runtimes.main) },
  ];
  for (const repoId of repoIds) {
    const repo = project.repos.find((r) => r.id === repoId);
    if (!repo) continue;
    const plan = repoPlans?.find((item) => item.repoId === repo.id);
    sections.push({
      role: repo.role,
      repoId: repo.id,
      cwd: plan?.worktreePath ?? repo.path,
      runtime: normalizeRuntimeId(plan?.runtime ?? runtimes.sub),
    });
  }
  return sections;
}

/** 过滤掉已清理的 worktree 小节，保留 main；用于拉起会话前的分支选择。 */
export function filterLaunchSections(
  sections: SectionEntry[],
  repoPlans?: RepoPlan[],
): SectionEntry[] {
  const cleaned = new Set(
    (repoPlans ?? []).filter((plan) => plan.cleanedAt).map((plan) => plan.repoId),
  );
  return sections.filter(
    (section) => section.role === 'main' || !cleaned.has(section.repoId ?? ''),
  );
}

export interface BuildPlanOptions {
  threadIdByKey?: Record<string, string>;
  runtimeByKey?: Record<string, string>;
  newSession?: boolean;
}

export function buildTaskPlans(
  project: ProjectRecord,
  version: string,
  versionPath: string,
  sections: SectionEntry[],
  options: BuildPlanOptions = {},
): LaunchPlan[] {
  const mainAgentId = agentIdFor(project.id, version, 'main');
  return sections.map((section) => {
    const repoId = section.repoId ?? '';
    const key = sectionKey(section);
    const threadId = options.newSession ? '' : (options.threadIdByKey?.[key] ?? '');
    const runtime = normalizeRuntimeId(options.runtimeByKey?.[key] ?? section.runtime);
    return buildPlan({
      project: project.id,
      version,
      repoId,
      role: section.role,
      cwd: section.cwd ?? '',
      parentId: section.role === 'main' ? null : mainAgentId,
      runtime,
      threadId,
      versionDir: versionPath,
    });
  });
}

/** task new / task open 拉起新会话后自动发给主 Agent 的第一条消息：版本目标 + 主 Agent 流程。 */
export function buildKickoffPrompt(
  projectId: string,
  version: string,
  description: string,
): string {
  const goal = description.trim() || '见版本目录 README / 需求文档';
  return (
    `${projectId}/${version} 任务已创建：子 Agent 已拉起并由 aw 自动预热、自动绑定会话 ID` +
    `（cli aw task list --json 的 phase / warmup / dispatch 可直接看进度，不要读屏、不要手写 AppleScript、不要手动复制 handoff）。` +
    `版本目标：${goal}。` +
    `请先读当前目录的 AGENTS.md 与 README.md，按主 Agent 流程确认现状并拆分任务；` +
    `首次下发用 cli aw task dispatch ${projectId}/${version} <repoId> --brief <任务包 brief.md 路径> --wait --json，` +
    `下发后用 cli aw task wait ${projectId}/${version} --json 阻塞等待（task wait 只等待已 dispatch 的子 Agent）并验收汇报。`
  );
}

/** 解析 `<project>/<version>`；未提供时交互式选择。 */
export async function resolveTaskTarget(
  workspace: string,
  positional: string[],
): Promise<{ project: ProjectRecord; task: TaskRecord } | null> {
  let projectId: string;
  let version: string | undefined;
  const raw = positional[0];
  if (raw) {
    const [p, v] = raw.split('/');
    if (!p || !v) throw new Error('目标格式应为 <project>/<version>');
    projectId = p;
    version = v;
  } else {
    const projects = listProjectRecords(workspace).filter((p) => p.tasks.length > 0);
    if (projects.length === 0) {
      console.log(pc.yellow('还没有已创建的版本，先执行 cli aw task new。'));
      return null;
    }
    const answer = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'projectId',
        message: '选择项目',
        choices: projects.map((p) => ({
          name: truncateLabel(
            `${p.displayName || p.id}${p.displayName && p.displayName !== p.id ? ` (${p.id})` : ''} - ${p.description}`,
          ),
          value: p.id,
          short: p.displayName || p.id,
        })),
      },
    ]);
    projectId = String(answer.projectId);
  }

  const project = loadProjectRecord(workspace, projectId);
  if (!project) throw new Error(`找不到项目记录：${projectId}`);
  if (!version) {
    if (project.tasks.length === 0) {
      console.log(pc.yellow(`项目 ${project.id} 还没有版本，先执行 cli aw task new。`));
      return null;
    }
    const answer = await inquirer.prompt([
      {
        type: 'search-list',
        name: 'version',
        message: '选择版本',
        choices: project.tasks.map((t) => ({
          name: truncateLabel(`${t.version} - ${t.description}`),
          value: t.version,
          short: t.version,
        })),
      },
    ]);
    version = String(answer.version);
  }
  const task = project.tasks.find((t) => t.version === version);
  if (!task) throw new Error(`找不到版本记录：${projectId}/${version}`);
  return { project, task };
}
