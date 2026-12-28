import { projectDir, projectRecordPath } from './paths';
import { AgentDispatch, AgentWarmup, ProjectRecord, RepoRecord, TaskRecord } from './types';

/** 只读命令 --json 输出的协议版本；字段只增不改，破坏性调整时递增。 */
export const AW_JSON_SCHEMA_VERSION = 1;

export function emitJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

/** Unix 秒 → ISO-8601；空值或非法值返回 null。 */
export function isoFromSeconds(seconds?: number | null): string | null {
  if (!seconds) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function repoJson(repo: RepoRecord) {
  return {
    id: repo.id,
    name: repo.name,
    role: repo.role,
    path: repo.path,
    defaultBranch: repo.defaultBranch || '',
  };
}

export function taskSummaryJson(task: TaskRecord) {
  const mainRuntime = (task.mainRuntime ?? '').trim() || 'codex';
  const subRuntime = (task.subRuntime ?? '').trim() || mainRuntime;
  return {
    version: task.version,
    description: task.description,
    repos: [...task.repos],
    mainRuntime,
    subRuntime,
    createdAt: task.createdAt || null,
    doneAt: task.doneAt ?? null,
    status: task.doneAt ? 'completed' : 'in_progress',
  };
}

export function projectJson(workspace: string, project: ProjectRecord) {
  return {
    id: project.id,
    displayName: project.displayName || project.id,
    description: project.description,
    createdAt: project.createdAt || null,
    directory: projectDir(workspace, project.id),
    metadataPath: projectRecordPath(workspace, project.id),
    repos: project.repos.map(repoJson),
    tasks: project.tasks.map(taskSummaryJson),
  };
}

/** Agent 预热状态 → 稳定 JSON（无预热记录时返回 null）。 */
export function warmupJson(warmup?: AgentWarmup | null) {
  if (!warmup) return null;
  return {
    status: warmup.status,
    sentAt: isoFromSeconds(warmup.sentAt),
    confirmedAt: isoFromSeconds(warmup.confirmedAt),
    error: warmup.error ?? null,
  };
}

/** Agent 下发状态 → 稳定 JSON（未下发时返回 null）。 */
export function dispatchJson(dispatch?: AgentDispatch | null) {
  if (!dispatch) return null;
  return {
    id: dispatch.id,
    kind: dispatch.kind,
    status: dispatch.status,
    project: dispatch.project,
    version: dispatch.version,
    repoId: dispatch.repoId,
    topic: dispatch.topic,
    handoffPath: dispatch.handoffPath,
    briefPath: dispatch.briefPath,
    reportPath: dispatch.reportPath,
    sentAt: isoFromSeconds(dispatch.sentAt),
    confirmedAt: isoFromSeconds(dispatch.confirmedAt),
  };
}
