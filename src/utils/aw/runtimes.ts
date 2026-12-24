import { sendText } from './iterm';
import {
  findQoderSessionByCwd,
  inspectQoderAgent,
  qoderFindPid,
  qoderHasSessionEvidence,
  qoderInstalled,
  qoderLaunchCommand,
} from './qoder';
import { findRollout, findThreadByCwd, summarizeRollout } from './rollout';
import { classifyQoderScreen, classifyScreen as classifyCodexScreen } from './screen';
import { shellQuote } from './shell';
import {
  AgentRecord,
  AgentRole,
  ItermSession,
  PsRow,
  RETRY_PROMPTS,
  RolloutSummary,
  ScreenInfo,
  WatchdogConfig,
} from './types';

/** 默认 runtime；旧数据缺少 runtime 时一律按 Codex 处理。 */
export const DEFAULT_RUNTIME = 'codex';

export interface RuntimeInspectContext {
  agent: AgentRecord;
  cfg: WatchdogConfig;
  sessions: ItermSession[];
  psRows: PsRow[];
  now: number;
}

export interface RuntimeInspectDeps {
  readScreen?: (uuid: string) => string | null;
  /** 按会话 ID 找 rollout / 会话证据文件；Codex 对应 findRollout。 */
  findSession?: (sessionId: string) => string | null;
}

export interface RuntimeInspection {
  state: string;
  pid: string | null;
  pidSource: string;
  sessionCount: number;
  rollout: RolloutSummary;
  screen: ScreenInfo;
  checkedAt: number;
}

/**
 * Agent runtime 适配器：把启动命令、会话识别、巡检、续跑等 runtime 专属逻辑收在一处。
 * 公共层只负责 iTerm 分屏、文本发送、worktree、registry、合并清理与状态聚合。
 */
export interface RuntimeAdapter {
  id: string;
  label: string;
  description: string;
  /** 在 runtime 会话内能读到会话 ID 的环境变量名。 */
  sessionEnvVar: string;
  /** runtime 是否自己会重试 429；为 true 时 watchdog 不得重复续跑。 */
  selfRetries: boolean;
  isAvailable(): boolean;
  sessionIdFromEnv(env: NodeJS.ProcessEnv): string;
  launchCommand(sessionId: string): string;
  findPid(
    agent: { threadId?: string; tty?: string },
    table: PsRow[],
  ): { pid: string | null; source: string };
  findSessionByCwd(cwd: string, options: { minCreatedAt: number }): string | null;
  inspect(ctx: RuntimeInspectContext, deps: RuntimeInspectDeps): RuntimeInspection;
  /** 把屏幕文本判成空闲 / 执行中等状态；启动后据此判断 TUI 是否就绪。 */
  classifyScreen(screen: string, cfg: WatchdogConfig): ScreenInfo;
  retryPrompt(role: AgentRole): string;
  sendPrompt(sessionUuid: string, prompt: string): boolean;
  /** 是否能找到该会话的落盘证据（Codex 为 rollout 文件）。 */
  hasSessionEvidence(sessionId: string): boolean;
}

function emptyRollout(): RolloutSummary {
  return {
    found: false,
    path: null,
    turnId: '',
    open: false,
    lastEventTs: 0,
    lastTaskStartedTs: 0,
    lastTaskCompleteTs: 0,
    lastEventType: '',
    lastAgentMessage: '',
  };
}

function emptyScreen(): ScreenInfo {
  return {
    running: false,
    idle: false,
    inputPending: false,
    errorEvidence: false,
    evidence: '',
    lastPrompt: '',
  };
}

function codexFindPid(
  agent: { threadId?: string; tty?: string },
  table: PsRow[],
): { pid: string | null; source: string } {
  const threadId = agent.threadId ?? '';
  if (threadId) {
    const escaped = threadId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`\\bcodex\\s+resume\\s+${escaped}\\b`);
    for (const row of table) {
      if (pattern.test(row.command)) return { pid: row.pid, source: 'resume-cmdline' };
    }
  }
  const tty = (agent.tty ?? '').replace('/dev/', '');
  if (tty) {
    const candidates = table.filter(
      (row) => row.tty.replace('/dev/', '') === tty && /(^|\/)codex(\s|$)/.test(row.command),
    );
    if (candidates.length === 1) return { pid: candidates[0].pid, source: 'tty' };
  }
  return { pid: null, source: 'not-found' };
}

const CODEX_ADAPTER: RuntimeAdapter = {
  id: DEFAULT_RUNTIME,
  label: 'Codex CLI',
  description: 'OpenAI Codex CLI（codex / codex resume）',
  sessionEnvVar: 'CODEX_THREAD_ID',
  selfRetries: false,
  isAvailable: () => true,
  sessionIdFromEnv: (env) => (env.CODEX_THREAD_ID ?? '').trim(),
  launchCommand: (sessionId) => (sessionId ? `codex resume ${shellQuote(sessionId)}` : 'codex'),
  findPid: codexFindPid,
  findSessionByCwd: (cwd, options) => findThreadByCwd(cwd, { minCreatedAt: options.minCreatedAt }),
  inspect: (ctx, deps) => {
    const { agent, cfg, sessions, psRows, now } = ctx;
    const readScreen = deps.readScreen;
    const findSession = deps.findSession ?? ((id: string) => findRollout(id));

    const uuid = agent.sessionUuid ?? '';
    const matches = uuid ? sessions.filter((s) => s.uuid === uuid) : [];
    const { pid, source: pidSource } = codexFindPid(agent, psRows);
    const rollout = summarizeRollout(findSession(agent.threadId ?? ''));
    const screen = matches.length === 1 && readScreen ? readScreen(uuid) : null;
    const screenInfo = classifyCodexScreen(screen ?? '', cfg);

    let state: string;
    if (!pid) state = 'process_missing';
    else if (matches.length === 0) state = 'session_missing';
    else if (matches.length > 1) state = 'uuid_ambiguous';
    else if (screen === null) state = 'screen_unreadable';
    // 新会话要等第一次输入才产生 Codex thread：未绑定时不是异常，不能报 rollout_missing。
    else if (!agent.threadId) state = 'awaiting_input';
    else if (!rollout.found) state = 'rollout_missing';
    else if (screenInfo.running) state = 'running';
    else if (screenInfo.inputPending) state = 'input_pending';
    else if (rollout.open) {
      const idleFor = now - (rollout.lastEventTs || now);
      if (screenInfo.errorEvidence) state = 'aborted_429';
      else if (idleFor >= cfg.idleStallSeconds) state = 'aborted_other';
      else state = 'between_steps';
    } else {
      const age = now - (rollout.lastEventTs || 0);
      if (screenInfo.errorEvidence && age <= cfg.maxAbortAgeSeconds) state = 'aborted_429';
      else state = 'completed';
    }

    return {
      state,
      pid,
      pidSource,
      sessionCount: matches.length,
      rollout,
      screen: screenInfo,
      checkedAt: now,
    };
  },
  retryPrompt: (role) => RETRY_PROMPTS[role === 'main' ? 'main' : 'sub'],
  sendPrompt: (sessionUuid, prompt) => sendText(sessionUuid, prompt),
  classifyScreen: (screen, cfg) => classifyCodexScreen(screen, cfg),
  hasSessionEvidence: (sessionId) => Boolean(findRollout(sessionId)),
};

/** Qoder CN CLI：启动后立即写入 `<sessionId>/state.json`，可按 cwd 自动补绑。 */
const QODERCN_ADAPTER: RuntimeAdapter = {
  id: 'qodercn',
  label: 'Qoder CN CLI',
  description: 'Qoder CN CLI（qodercn / qoderclicn）',
  // Qoder 不会把会话 ID 注入子进程环境，仅在用户手动 export 时作为兜底。
  sessionEnvVar: 'QODER_SESSION_ID',
  // Qoder 自身有模型请求重试；但最终仍会把失败写入 transcript，watchdog 仍需兜底续跑。
  selfRetries: false,
  isAvailable: qoderInstalled,
  sessionIdFromEnv: (env) => (env.QODER_SESSION_ID ?? '').trim(),
  launchCommand: qoderLaunchCommand,
  findPid: qoderFindPid,
  findSessionByCwd: (cwd, options) =>
    findQoderSessionByCwd(cwd, { minCreatedAt: options.minCreatedAt }),
  inspect: (ctx, deps) =>
    inspectQoderAgent(ctx, { readScreen: deps.readScreen, findSession: deps.findSession }),
  retryPrompt: (role) => RETRY_PROMPTS[role === 'main' ? 'main' : 'sub'],
  sendPrompt: (sessionUuid, prompt) => sendText(sessionUuid, prompt),
  classifyScreen: (screen, cfg) => classifyQoderScreen(screen, cfg),
  hasSessionEvidence: (sessionId) => qoderHasSessionEvidence(sessionId),
};

const adapters = new Map<string, RuntimeAdapter>([
  [DEFAULT_RUNTIME, CODEX_ADAPTER],
  [QODERCN_ADAPTER.id, QODERCN_ADAPTER],
]);

export function registerRuntime(adapter: RuntimeAdapter): void {
  adapters.set(adapter.id, adapter);
}

export function unregisterRuntime(id: string): void {
  if (id === DEFAULT_RUNTIME) return;
  adapters.delete(id);
}

export function normalizeRuntimeId(value?: string | null): string {
  const trimmed = (value ?? '').trim();
  return trimmed || DEFAULT_RUNTIME;
}

export function findRuntime(id?: string | null): RuntimeAdapter | null {
  return adapters.get(normalizeRuntimeId(id)) ?? null;
}

export function requireRuntime(id?: string | null): RuntimeAdapter {
  const runtimeId = normalizeRuntimeId(id);
  const adapter = adapters.get(runtimeId);
  if (!adapter) throw new Error(`未注册的 Agent runtime：${runtimeId}`);
  return adapter;
}

export function listRuntimes(options: { availableOnly?: boolean } = {}): RuntimeAdapter[] {
  const all = [...adapters.values()];
  return all
    .filter((adapter) => !options.availableOnly || adapter.isAvailable())
    .sort((a, b) =>
      a.id === DEFAULT_RUNTIME ? -1 : b.id === DEFAULT_RUNTIME ? 1 : a.id.localeCompare(b.id),
    );
}

export function runtimeLabel(id?: string | null): string {
  return findRuntime(id)?.label ?? normalizeRuntimeId(id);
}

export function agentRuntimeId(agent: { runtime?: string } | null | undefined): string {
  return normalizeRuntimeId(agent?.runtime);
}

export function taskMainRuntime(task: { mainRuntime?: string } | null | undefined): string {
  return normalizeRuntimeId(task?.mainRuntime);
}

export function taskSubRuntime(
  task: { subRuntime?: string; mainRuntime?: string } | null | undefined,
): string {
  const sub = (task?.subRuntime ?? '').trim();
  return sub || taskMainRuntime(task);
}

/** 可用 runtime 的交互选择项；只有已实现且可用的 runtime 才会出现在菜单里。 */
export function runtimeChoices(): { name: string; value: string; short: string }[] {
  return listRuntimes({ availableOnly: true }).map((adapter) => ({
    name: `${adapter.label} - ${adapter.description}`,
    value: adapter.id,
    short: adapter.label,
  }));
}

/** 测试或异常路径下构造空巡检结果的兜底。 */
export function unknownInspection(
  agentId: string,
  runtime: string,
  now: number,
): RuntimeInspection {
  return {
    state: 'unknown',
    pid: null,
    pidSource: 'unknown_runtime',
    sessionCount: 0,
    rollout: emptyRollout(),
    screen: emptyScreen(),
    checkedAt: now,
  };
}
