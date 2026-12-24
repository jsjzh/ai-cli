import fs from 'fs';
import path from 'path';
import { expandHome, homeDir } from './paths';
import { classifyQoderScreen } from './screen';
import { shellQuote } from './shell';
import {
  AgentRecord,
  DEFAULT_WATCHDOG_CONFIG,
  ItermSession,
  PsRow,
  RolloutSummary,
  ScreenInfo,
  WatchdogConfig,
} from './types';
import { samePath } from './worktree';

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const QODER_EXEC_RE = /(^|\/)(?:qoderclicn|qodercn)(?:\s|$)/;
const QODER_CLI_EXEC_RE = /(^|\/)qoderclicn(?:\s|$)/;
const TAIL_INITIAL_BYTES = 4 * 1024 * 1024;
const TAIL_MAX_BYTES = 32 * 1024 * 1024;

interface QoderSessionState {
  sessionId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  workspaceDirectories?: unknown;
}

export interface QoderTranscriptSummary extends RolloutSummary {
  /** 最近一轮出现 API 限流错误，且之后没有新的完成/工具进展。 */
  apiError: boolean;
  apiErrorEvidence: string;
}

export interface FindQoderSessionOptions {
  /** 只接受不早于该时间（Unix 秒）创建的会话；用于排除同一 cwd 的历史会话。 */
  minCreatedAt?: number;
  qoderHome?: string;
}

export interface QoderInspectContext {
  agent: AgentRecord;
  cfg: WatchdogConfig;
  sessions: ItermSession[];
  psRows: PsRow[];
  now: number;
}

export interface QoderInspectDeps {
  readScreen?: (uuid: string) => string | null;
  /** 按会话 ID 找 Qoder transcript；测试可注入。 */
  findSession?: (sessionId: string) => string | null;
}

export interface QoderInspection {
  state: string;
  pid: string | null;
  pidSource: string;
  sessionCount: number;
  rollout: RolloutSummary;
  screen: ScreenInfo;
  checkedAt: number;
}

export function qoderHomeDir(): string {
  const configured = (process.env.QODERCN_CONFIG_DIR ?? process.env.QODER_CONFIG_DIR ?? '').trim();
  return configured ? expandHome(configured) : path.join(homeDir(), '.qoder-cn');
}

function isSafeSessionId(sessionId: string): boolean {
  return SESSION_ID_RE.test(sessionId);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function statMtimeSeconds(file: string): number {
  try {
    return fs.statSync(file).mtimeMs / 1000;
  } catch {
    return 0;
  }
}

function parseQoderTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value / 1000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return 0;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return numeric > 1e12 ? numeric / 1000 : numeric;
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? 0 : ms / 1000;
}

function readTailText(
  file: string,
  stopWhen: (chunk: string) => boolean,
  initialLimit = TAIL_INITIAL_BYTES,
  maxLimit = TAIL_MAX_BYTES,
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
      if (stopWhen(chunk) || limit >= maxLimit || limit >= size || size === 0) return chunk;
      limit *= 2;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function projectDirs(qoderHome: string): string[] {
  const root = path.join(qoderHome, 'projects');
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

function safeChildDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function safeFileNames(dir: string, suffix: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function newestExisting(candidates: string[]): string | null {
  let best: { file: string; mtime: number } | null = null;
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      if (!best || stat.mtimeMs > best.mtime) best = { file, mtime: stat.mtimeMs };
    } catch {
      // ignore
    }
  }
  return best?.file ?? null;
}

export function findQoderTranscript(
  sessionId: string,
  qoderHome: string = qoderHomeDir(),
): string | null {
  if (!isSafeSessionId(sessionId)) return null;
  const candidates: string[] = [];
  for (const dir of projectDirs(qoderHome)) {
    const file = path.join(dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) candidates.push(file);
  }
  return newestExisting(candidates);
}

export function findQoderSessionState(
  sessionId: string,
  qoderHome: string = qoderHomeDir(),
): string | null {
  if (!isSafeSessionId(sessionId)) return null;
  const candidates: string[] = [];
  for (const dir of projectDirs(qoderHome)) {
    const file = path.join(dir, sessionId, 'state.json');
    if (fs.existsSync(file)) candidates.push(file);
  }
  return newestExisting(candidates);
}

export function qoderHasSessionEvidence(sessionId: string): boolean {
  if (!sessionId) return false;
  return Boolean(findQoderTranscript(sessionId) || findQoderSessionState(sessionId));
}

function workspaceMatches(directories: unknown, cwd: string): boolean {
  if (!Array.isArray(directories)) return false;
  return directories.some(
    (directory) => typeof directory === 'string' && directory.trim() && samePath(directory, cwd),
  );
}

function locateSessionByState(
  cwd: string,
  qoderHome: string,
  minCreatedAt: number,
): { sessionId: string; createdAt: number } | null {
  let best: { sessionId: string; createdAt: number; updatedAt: number } | null = null;
  for (const dir of projectDirs(qoderHome)) {
    for (const sessionId of safeChildDirs(dir)) {
      if (!isSafeSessionId(sessionId)) continue;
      const stateFile = path.join(dir, sessionId, 'state.json');
      const raw = readJson(stateFile);
      if (!raw || typeof raw !== 'object') continue;
      const state = raw as QoderSessionState;
      if (!workspaceMatches(state.workspaceDirectories, cwd)) continue;
      const createdAt = parseQoderTime(state.createdAt) || statMtimeSeconds(stateFile);
      if (createdAt < minCreatedAt) continue;
      const updatedAt = parseQoderTime(state.updatedAt) || createdAt;
      if (
        !best ||
        createdAt > best.createdAt ||
        (createdAt === best.createdAt && updatedAt > best.updatedAt)
      ) {
        best = { sessionId, createdAt, updatedAt };
      }
    }
  }
  return best ? { sessionId: best.sessionId, createdAt: best.createdAt } : null;
}

function transcriptWorkspaceInfo(
  file: string,
): { directories: string[]; createdAt: number } | null {
  const chunk = readTailText(file, (text) => text.includes('workspace-directories'));
  if (chunk === null) return null;
  const directories = new Set<string>();
  let createdAt = 0;

  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type === 'workspace-directories' && Array.isArray(obj.directories)) {
      for (const directory of obj.directories) {
        if (typeof directory === 'string' && directory.trim()) directories.add(directory);
      }
    }
    const ts = parseQoderTime(obj?.timestamp);
    if (ts > 0 && (!createdAt || ts < createdAt)) createdAt = ts;
  }

  if (directories.size === 0) return null;
  return { directories: [...directories], createdAt: createdAt || statMtimeSeconds(file) };
}

function locateSessionByTranscript(
  cwd: string,
  qoderHome: string,
  minCreatedAt: number,
): { sessionId: string; createdAt: number } | null {
  let best: { sessionId: string; createdAt: number } | null = null;
  for (const dir of projectDirs(qoderHome)) {
    for (const name of safeFileNames(dir, '.jsonl')) {
      const sessionId = name.slice(0, -'.jsonl'.length);
      if (!isSafeSessionId(sessionId)) continue;
      const info = transcriptWorkspaceInfo(path.join(dir, name));
      if (!info || !workspaceMatches(info.directories, cwd)) continue;
      if (info.createdAt < minCreatedAt) continue;
      if (!best || info.createdAt > best.createdAt) {
        best = { sessionId, createdAt: info.createdAt };
      }
    }
  }
  return best;
}

/**
 * 按工作目录反查最新的 Qoder CN 会话。
 * Qoder 启动后会立即写入 `<sessionId>/state.json`，因此新会话通常无需等第一次输入即可补绑。
 */
export function findQoderSessionByCwd(
  cwd: string,
  options: FindQoderSessionOptions = {},
): string | null {
  if (!cwd) return null;
  const qoderHome = options.qoderHome ?? qoderHomeDir();
  const minCreatedAt = Math.max(0, Math.floor(options.minCreatedAt ?? 0));
  const fromState = locateSessionByState(cwd, qoderHome, minCreatedAt);
  if (fromState) return fromState.sessionId;
  return locateSessionByTranscript(cwd, qoderHome, minCreatedAt)?.sessionId ?? null;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text);
  }
  return parts.join('\n');
}

function assistantText(message: any): string {
  return contentText(message?.content).trim().slice(0, 500);
}

function isHumanPromptRecord(obj: any): boolean {
  if (obj?.type !== 'user' || obj?.origin?.kind !== 'human') return false;
  const content = obj?.message?.content;
  if (!obj?.humanInput && Array.isArray(content)) {
    if (content.some((item: any) => item?.type === 'tool_result')) return false;
  }
  return true;
}

function errorValueText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return ['code', 'type', 'message', 'error', 'errorMessage', 'details']
      .map((key) => errorValueText(record[key]))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

/**
 * API 错误在 Qoder transcript 里有两种形态：
 * - assistant + `isApiErrorMessage: true`（`message.model` 为 `<synthetic>`），错误详情分散在
 *   `message.content` / `error` / `errorDetails` / `errorFallbackMessage` / `displayErrorCode`；
 * - meta user（非 human origin），文本形如 `[API Error: ...]`。
 */
function apiErrorText(obj: any): string {
  if (obj?.isApiErrorMessage === true || obj?.message?.isApiErrorMessage === true) {
    const parts = [
      contentText(obj?.message?.content),
      errorValueText(obj?.error),
      errorValueText(obj?.errorDetails),
      errorValueText(obj?.errorFallbackMessage),
      errorValueText(obj?.displayErrorCode),
    ];
    return parts
      .map((part) => part.trim())
      .filter(Boolean)
      .join(' ')
      .slice(0, 500);
  }
  if (obj?.type === 'user' && obj?.origin?.kind !== 'human') {
    const text = contentText(obj?.message?.content).trim();
    if (/^\[API Error/i.test(text)) return text.slice(0, 500);
  }
  return '';
}

/**
 * 解析 Qoder transcript。只把 `origin.kind === "human"` 的 user 记录当 prompt，
 * 明确忽略工具返回；只有 assistant 的 `end_turn` 才算一轮完成。
 */
export function summarizeQoderTranscript(
  transcriptPath: string | null,
  errorPatterns: string[] = DEFAULT_WATCHDOG_CONFIG.errorPatterns,
): QoderTranscriptSummary {
  const result: QoderTranscriptSummary = {
    found: Boolean(transcriptPath && fs.existsSync(transcriptPath)),
    path: transcriptPath,
    turnId: '',
    open: false,
    lastEventTs: 0,
    lastTaskStartedTs: 0,
    lastTaskCompleteTs: 0,
    lastEventType: '',
    lastAgentMessage: '',
    apiError: false,
    apiErrorEvidence: '',
  };
  if (!transcriptPath || !result.found) return result;

  // 读取尾部直到出现人类 prompt：忽略工具返回产生的 user 记录，避免把 tool_result 当轮次起点。
  const chunk = readTailText(transcriptPath, (text) =>
    /"origin"\s*:\s*\{\s*"kind"\s*:\s*"human"/.test(text),
  );
  if (chunk === null) {
    result.found = false;
    return result;
  }

  interface EventItem {
    seq: number;
    ts: number;
    type: string;
  }

  let lastStart: EventItem | null = null;
  let lastProgress: EventItem | null = null;
  let lastComplete: EventItem | null = null;
  let lastError: (EventItem & { evidence: string }) | null = null;
  let lineSeq = 0;

  for (const line of chunk.split('\n')) {
    lineSeq += 1;
    if (!line.trim().startsWith('{')) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts =
      parseQoderTime(obj?.timestamp) ||
      (obj?.type === 'runtime-config' ? parseQoderTime(obj?.timestamp) : 0);

    if (isHumanPromptRecord(obj)) {
      const promptId = String(obj?.promptId ?? obj?.uuid ?? '').trim();
      lastStart = {
        seq: lineSeq,
        ts,
        type: 'task_started',
      };
      result.turnId = promptId || `human-${lineSeq}`;
      result.lastTaskStartedTs = ts;
      continue;
    }

    const errorText = apiErrorText(obj);
    if (errorText) {
      const matched = errorPatterns
        .map((pattern) => new RegExp(pattern, 'i').exec(errorText)?.[0] ?? '')
        .find(Boolean);
      if (matched) {
        lastError = { seq: lineSeq, ts, type: 'api_error', evidence: matched.slice(0, 200) };
      }
      continue;
    }
    if (obj?.type !== 'assistant') continue;

    const stopReason = obj?.message?.stop_reason;
    if (stopReason === 'end_turn') {
      const item: EventItem = { seq: lineSeq, ts, type: 'task_complete' };
      lastComplete = item;
      lastProgress = item;
      result.lastTaskCompleteTs = ts;
      result.lastAgentMessage = assistantText(obj.message);
    } else if (stopReason === 'tool_use') {
      lastProgress = { seq: lineSeq, ts, type: 'tool_use' };
    }
  }

  const events: EventItem[] = [lastStart, lastProgress, lastError].filter(Boolean) as EventItem[];
  if (events.length > 0) {
    const latest = events.reduce((a, b) => (b.seq > a.seq ? b : a));
    result.lastEventType = latest.type;
    result.lastEventTs = latest.ts || statMtimeSeconds(transcriptPath);
  }

  if (lastStart) {
    result.open = !lastComplete || lastComplete.seq < lastStart.seq;
    result.apiError = Boolean(
      lastError &&
      lastError.seq > lastStart.seq &&
      (!lastProgress || lastError.seq > lastProgress.seq),
    );
    result.apiErrorEvidence = result.apiError ? (lastError?.evidence ?? '') : '';
  }

  return result;
}

export function qoderFindPid(
  agent: { threadId?: string; tty?: string },
  table: PsRow[],
): { pid: string | null; source: string } {
  const threadId = (agent.threadId ?? '').trim();
  if (threadId) {
    const escaped = threadId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(
      `(?:^|\\s)(?:--resume|-r|--session-id)(?:=|\\s+)${escaped}(?=\\s|$)`,
    );
    for (const row of table) {
      if (QODER_EXEC_RE.test(row.command) && pattern.test(row.command)) {
        return { pid: row.pid, source: 'resume-cmdline' };
      }
    }
  }

  const tty = (agent.tty ?? '').replace('/dev/', '');
  if (tty) {
    const candidates = table.filter(
      (row) => row.tty.replace('/dev/', '') === tty && QODER_EXEC_RE.test(row.command),
    );
    if (candidates.length === 1) return { pid: candidates[0].pid, source: 'tty' };
    const cliCandidates = candidates.filter((row) => QODER_CLI_EXEC_RE.test(row.command));
    if (cliCandidates.length === 1) return { pid: cliCandidates[0].pid, source: 'tty' };
  }
  return { pid: null, source: 'not-found' };
}

export function inspectQoderAgent(
  ctx: QoderInspectContext,
  deps: QoderInspectDeps = {},
): QoderInspection {
  const { agent, cfg, sessions, psRows, now } = ctx;
  const uuid = agent.sessionUuid ?? '';
  const matches = uuid ? sessions.filter((session) => session.uuid === uuid) : [];
  const { pid, source: pidSource } = qoderFindPid(agent, psRows);
  const screen = matches.length === 1 && deps.readScreen ? deps.readScreen(uuid) : null;
  const screenInfo = classifyQoderScreen(screen ?? '', cfg);
  const transcriptPath = agent.threadId
    ? deps.findSession
      ? deps.findSession(agent.threadId)
      : findQoderTranscript(agent.threadId)
    : null;
  const analysis = summarizeQoderTranscript(transcriptPath, cfg.errorPatterns);
  const hasStateEvidence = Boolean(agent.threadId && findQoderSessionState(agent.threadId));

  let state: string;
  if (!pid) state = 'process_missing';
  else if (matches.length === 0) state = 'session_missing';
  else if (matches.length > 1) state = 'uuid_ambiguous';
  else if (screen === null) state = 'screen_unreadable';
  else if (!agent.threadId) state = 'awaiting_input';
  else if (screenInfo.running) state = 'running';
  else if (!analysis.found) state = hasStateEvidence ? 'awaiting_input' : 'rollout_missing';
  else if (!analysis.turnId) state = 'awaiting_input';
  else if (screenInfo.inputPending) state = 'input_pending';
  else if (analysis.open) {
    const idleFor = now - (analysis.lastEventTs || now);
    const errorAge = now - (analysis.lastEventTs || 0);
    // Qoder 的 API error 会一直留在 transcript 里直到下一轮开始，超过重试窗口后不再当作 429。
    if ((screenInfo.errorEvidence || analysis.apiError) && errorAge <= cfg.maxAbortAgeSeconds) {
      state = 'aborted_429';
    } else if (idleFor >= cfg.idleStallSeconds) {
      state = 'aborted_other';
    } else {
      state = 'between_steps';
    }
  } else {
    const age = now - (analysis.lastEventTs || 0);
    if ((screenInfo.errorEvidence || analysis.apiError) && age <= cfg.maxAbortAgeSeconds) {
      state = 'aborted_429';
    } else {
      state = 'completed';
    }
  }

  return {
    state,
    pid,
    pidSource,
    sessionCount: matches.length,
    rollout: analysis,
    screen: screenInfo,
    checkedAt: now,
  };
}

function isExecutable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function commandOnPath(name: string, envPath: string = process.env.PATH ?? ''): boolean {
  if (name.includes(path.sep)) return isExecutable(name);
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    if (isExecutable(path.join(dir, name))) return true;
  }
  return false;
}

/** Qoder CN 已知安装位置；GUI / 非 login shell 的 PATH 可能不含 ~/.local/bin。 */
function qoderKnownCliPaths(home: string = homeDir()): string[] {
  return [
    path.join(home, '.qoder-cn', 'entry', 'qodercn'),
    path.join(home, '.local', 'bin', 'qoderclicn'),
  ];
}

export function locateQoderCli(
  envPath: string = process.env.PATH ?? '',
  home: string = homeDir(),
): string | null {
  if (commandOnPath('qodercn', envPath)) return 'qodercn';
  if (commandOnPath('qoderclicn', envPath)) return 'qoderclicn';
  for (const candidate of qoderKnownCliPaths(home)) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function qoderCliCommand(envPath: string = process.env.PATH ?? ''): string {
  const cli = locateQoderCli(envPath);
  if (!cli) return 'qodercn';
  return cli.includes(path.sep) ? shellQuote(cli) : cli;
}

export function qoderInstalled(): boolean {
  return locateQoderCli() !== null;
}

export function qoderLaunchCommand(sessionId: string): string {
  const bin = qoderCliCommand();
  // Qoder CN 没有稳定注入会话 ID 环境变量，自动绑定依赖 state.json；恢复时显式传 --resume。
  return sessionId
    ? `${bin} --resume ${shellQuote(sessionId)} --permission-mode bypass_permissions`
    : `${bin} --permission-mode bypass_permissions`;
}
