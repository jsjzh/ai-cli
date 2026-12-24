import fs from 'fs';
import path from 'path';
import { run } from '../exec';
import { codexHomeDir } from './paths';
import { RolloutSummary } from './types';

const THREAD_ID_RE = /^[0-9a-fA-F-]+$/;

export function parseIsoSeconds(value: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms / 1000;
}

function findRolloutByGlob(threadId: string, codexHome: string): string | null {
  const root = path.join(codexHome, 'sessions');
  const suffix = `-${threadId}.jsonl`;
  if (!fs.existsSync(root)) return null;

  const walk = (dir: string): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(full);
        if (found) return found;
      } else if (entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) {
        return full;
      }
    }
    return null;
  };
  return walk(root);
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface FindThreadByCwdOptions {
  /** 只接受不早于该时间（Unix 秒）创建的 thread；用于排除同一 cwd 的历史会话。 */
  minCreatedAt?: number;
  codexHome?: string;
}

/**
 * 按工作目录反查最新的 Codex thread。
 * aw 拉起的分屏 cwd 按 project/version/repo 唯一，启动后没执行 bind 时可以据此自动补绑。
 */
export function findThreadByCwd(cwd: string, options: FindThreadByCwdOptions = {}): string | null {
  if (!cwd) return null;
  const codexHome = options.codexHome ?? codexHomeDir();
  const db = path.join(codexHome, 'state_5.sqlite');
  if (!fs.existsSync(db)) return null;
  const minCreatedAt = Math.max(0, Math.floor(options.minCreatedAt ?? 0));
  // source 以 {"subagent" 开头的是 Codex 内部派生的子线程，不是 aw 的会话，排除。
  const sql =
    `select id from threads ` +
    `where cwd = ${sqlLiteral(cwd)} ` +
    `and archived = 0 ` +
    `and created_at >= ${minCreatedAt} ` +
    `and source not like '{"subagent%' ` +
    `order by created_at desc, updated_at desc limit 1;`;
  try {
    const result = run('sqlite3', ['-readonly', db, sql], { timeout: 3000 });
    const found = result.stdout.split('\n')[0]?.trim() ?? '';
    return result.status === 0 && THREAD_ID_RE.test(found) ? found : null;
  } catch {
    return null;
  }
}

export function findRollout(threadId: string, codexHome: string = codexHomeDir()): string | null {
  if (!threadId || !THREAD_ID_RE.test(threadId)) return null;

  const db = path.join(codexHome, 'state_5.sqlite');
  if (fs.existsSync(db)) {
    try {
      const result = run(
        'sqlite3',
        ['-readonly', db, `select rollout_path from threads where id = '${threadId}' limit 1;`],
        { timeout: 3000 },
      );
      const found = result.stdout.split('\n')[0]?.trim();
      if (result.status === 0 && found && fs.existsSync(found)) return found;
    } catch {
      // sqlite3 不可用时回退到文件扫描
    }
  }
  return findRolloutByGlob(threadId, codexHome);
}

function readTail(
  file: string,
  initialLimit = 2 * 1024 * 1024,
  maxLimit = 32 * 1024 * 1024,
): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    let limit = initialLimit;
    for (;;) {
      const start = Math.max(0, size - limit);
      const length = size - start;
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, start);
      const chunk = buffer.toString('utf8');
      if (chunk.includes('"task_started"') || limit >= maxLimit || limit >= size || size === 0) {
        return chunk;
      }
      limit *= 4;
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function summarizeRollout(rolloutPath: string | null): RolloutSummary {
  const result: RolloutSummary = {
    found: Boolean(rolloutPath),
    path: rolloutPath,
    turnId: '',
    open: false,
    lastEventTs: 0,
    lastTaskStartedTs: 0,
    lastTaskCompleteTs: 0,
    lastEventType: '',
    lastAgentMessage: '',
  };
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return result;
  const chunk = readTail(rolloutPath);
  if (chunk === null) return result;

  type EventItem = { ts: number; type: string; turnId: string };
  let lastStart: EventItem | null = null;
  let lastComplete: EventItem | null = null;
  let lastAbort: EventItem | null = null;

  for (const line of chunk.split('\n')) {
    if (
      !line.includes('"task_started"') &&
      !line.includes('"task_complete"') &&
      !line.includes('"turn_aborted"')
    ) {
      continue;
    }
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = obj?.payload ?? {};
    const type = payload.type;
    if (type !== 'task_started' && type !== 'task_complete' && type !== 'turn_aborted') continue;
    const item: EventItem = {
      ts: parseIsoSeconds(String(obj?.timestamp ?? '')),
      type,
      turnId: String(payload.turn_id ?? ''),
    };
    if (type === 'task_started') lastStart = item;
    else if (type === 'task_complete') {
      lastComplete = item;
      result.lastAgentMessage = String(payload.last_agent_message ?? '').slice(0, 500);
    } else lastAbort = item;
  }

  const events = [lastStart, lastComplete, lastAbort].filter(Boolean) as EventItem[];
  if (events.length > 0) {
    const latest = events.reduce((a, b) => (b.ts > a.ts ? b : a));
    result.lastEventType = latest.type;
    result.lastEventTs = latest.ts;
  }
  if (lastStart) {
    result.turnId = lastStart.turnId;
    result.lastTaskStartedTs = lastStart.ts;
    result.open = !lastComplete || lastComplete.ts < lastStart.ts;
    if (lastAbort && lastAbort.ts > lastStart.ts) result.open = false;
  }
  if (lastComplete) result.lastTaskCompleteTs = lastComplete.ts;
  return result;
}
