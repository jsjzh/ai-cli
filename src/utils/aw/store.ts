import fs from 'fs';
import path from 'path';
import {
  awRuntimeDir,
  homeDir,
  lockPath,
  logsDir,
  panesDir,
  projectRecordPath,
  projectsRecordDir,
  registryPath,
  statePath,
  watchdogConfigPath,
  watchdogLogPath,
} from './paths';
import {
  AgentRecord,
  DEFAULT_WATCHDOG_CONFIG,
  PaneRecord,
  ProjectRecord,
  RegistryData,
  StateData,
  WatchdogConfig,
} from './types';

export function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function ensureRuntime(home: string = homeDir()): void {
  for (const dir of [awRuntimeDir(home), logsDir(home), panesDir(home)]) {
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
  }
  if (!fs.existsSync(registryPath(home))) {
    writeJsonFile(registryPath(home), { version: 1, agents: {} });
  }
  if (!fs.existsSync(statePath(home))) {
    writeJsonFile(statePath(home), { version: 1, agents: {} });
  }
  if (!fs.existsSync(watchdogConfigPath(home))) {
    writeJsonFile(watchdogConfigPath(home), DEFAULT_WATCHDOG_CONFIG);
  }
}

export function loadRegistry(home: string = homeDir()): RegistryData {
  const data = readJsonFile<RegistryData>(registryPath(home), { version: 1, agents: {} });
  return {
    version: 1,
    agents: (data && typeof data.agents === 'object' && data.agents) || {},
  };
}

export function saveRegistry(registry: RegistryData, home: string = homeDir()): void {
  writeJsonFile(registryPath(home), registry);
}

export function upsertAgent(agent: AgentRecord, home: string = homeDir()): AgentRecord {
  const registry = loadRegistry(home);
  const old = registry.agents[agent.agentId];
  const merged: AgentRecord = {
    ...(old ?? {}),
    ...agent,
    registeredAt: old?.registeredAt ?? Date.now() / 1000,
    updatedAt: Date.now() / 1000,
  };
  registry.agents[agent.agentId] = merged;
  saveRegistry(registry, home);
  return merged;
}

export function removeAgent(agentId: string, home: string = homeDir()): boolean {
  const registry = loadRegistry(home);
  if (!registry.agents[agentId]) return false;
  delete registry.agents[agentId];
  saveRegistry(registry, home);
  const state = loadState(home);
  delete state.agents[agentId];
  saveState(state, home);
  deletePane(agentId, home);
  return true;
}

/** 注销某个版本的全部 Agent（registry / state / pane），用于 task done。 */
export function removeTaskAgents(
  project: string,
  version: string,
  home: string = homeDir(),
): number {
  const ids = new Set<string>();
  const registry = loadRegistry(home);
  for (const [agentId, agent] of Object.entries(registry.agents)) {
    if (agent.project === project && agent.version === version) {
      ids.add(agentId);
      delete registry.agents[agentId];
    }
  }
  if (ids.size > 0) saveRegistry(registry, home);

  for (const pane of listPanes(home)) {
    if (pane.project === project && pane.version === version) {
      ids.add(pane.agentId);
      deletePane(pane.agentId, home);
    }
  }

  const state = loadState(home);
  let stateChanged = false;
  for (const agentId of ids) {
    if (!state.agents[agentId]) continue;
    delete state.agents[agentId];
    stateChanged = true;
  }
  if (stateChanged) saveState(state, home);
  return ids.size;
}

export function panePath(agentId: string, home: string = homeDir()): string {
  return path.join(panesDir(home), `${agentId}.json`);
}

export function savePane(record: PaneRecord, home: string = homeDir()): void {
  ensureRuntime(home);
  writeJsonFile(panePath(record.agentId, home), record);
}

export function loadPane(agentId: string, home: string = homeDir()): PaneRecord | null {
  const file = panePath(agentId, home);
  if (!fs.existsSync(file)) return null;
  return readJsonFile<PaneRecord | null>(file, null);
}

export function deletePane(agentId: string, home: string = homeDir()): void {
  try {
    fs.unlinkSync(panePath(agentId, home));
  } catch {
    // ignore
  }
}

export function listPanes(home: string = homeDir()): PaneRecord[] {
  const dir = panesDir(home);
  ensureRuntime(home);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJsonFile<PaneRecord | null>(path.join(dir, name), null))
    .filter((record): record is PaneRecord => Boolean(record && record.agentId));
}

export function loadState(home: string = homeDir()): StateData {
  const data = readJsonFile<StateData>(statePath(home), { version: 1, agents: {} });
  return {
    version: 1,
    agents: (data && typeof data.agents === 'object' && data.agents) || {},
  };
}

export function saveState(state: StateData, home: string = homeDir()): void {
  writeJsonFile(statePath(home), state);
}

export function loadWatchdogConfig(home: string = homeDir()): WatchdogConfig {
  const saved = readJsonFile<Partial<WatchdogConfig>>(watchdogConfigPath(home), {});
  return { ...DEFAULT_WATCHDOG_CONFIG, ...(saved || {}) };
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function logEvent(event: string, fields: Record<string, unknown> = {}, home?: string): void {
  try {
    const h = home ?? homeDir();
    ensureRuntime(h);
    const record = { ts: isoNow(), event, ...fields };
    fs.appendFileSync(watchdogLogPath(h), JSON.stringify(record) + '\n', 'utf8');
  } catch {
    // 日志失败不影响主流程
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/** 文件锁：持有者进程已退出或锁超时都会被接管，避免残留锁卡住后续命令。 */
export function acquirePathLock(file: string, staleSeconds = 120): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const stat = fs.statSync(file);
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    const stale = Date.now() - stat.mtimeMs > staleSeconds * 1000;
    if (stale || !isProcessAlive(pid)) {
      fs.unlinkSync(file);
    }
  } catch {
    // 不存在锁文件
  }
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

export function releasePathLock(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // ignore
  }
}

export function acquireLock(home: string = homeDir(), staleSeconds = 120): boolean {
  ensureRuntime(home);
  return acquirePathLock(lockPath(home), staleSeconds);
}

export function releaseLock(home: string = homeDir()): void {
  releasePathLock(lockPath(home));
}

export function normalizeProjectRecord(raw: unknown): ProjectRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Partial<ProjectRecord> & Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id.trim()) return null;
  const id = record.id.trim();
  const displayName =
    typeof record.displayName === 'string' && record.displayName.trim()
      ? record.displayName.trim()
      : id;
  const repos = Array.isArray(record.repos)
    ? record.repos
        .filter((repo): repo is ProjectRecord['repos'][number] => Boolean(repo && repo.id))
        .map((repo) => ({ ...repo }))
    : [];
  const tasks = Array.isArray(record.tasks)
    ? record.tasks
        .filter((task): task is ProjectRecord['tasks'][number] => Boolean(task && task.version))
        .map((task) => ({ ...task }))
    : [];
  return {
    ...record,
    schemaVersion: record.schemaVersion === 2 ? 2 : 1,
    id,
    displayName,
    description: typeof record.description === 'string' ? record.description : '',
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    repos,
    tasks,
  } as ProjectRecord;
}

export function listProjectRecords(workspace: string): ProjectRecord[] {
  const dir = projectsRecordDir(workspace);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => normalizeProjectRecord(readJsonFile<unknown>(path.join(dir, name), null)))
    .filter((record): record is ProjectRecord => Boolean(record))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function loadProjectRecord(workspace: string, project: string): ProjectRecord | null {
  const file = projectRecordPath(workspace, project);
  if (!fs.existsSync(file)) return null;
  return normalizeProjectRecord(readJsonFile<unknown>(file, null));
}

export function saveProjectRecord(workspace: string, record: ProjectRecord): void {
  writeJsonFile(projectRecordPath(workspace, record.id), record);
}
