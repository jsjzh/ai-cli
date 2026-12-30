import { run } from '../exec';
import { listItermSessions, readScreen as itermReadScreen } from './iterm';
import { sendNotifyApplet } from './notify-app';
import { agentRuntimeId, findRuntime } from './runtimes';
import {
  acquireLock,
  loadRegistry,
  loadState,
  loadWatchdogConfig,
  logEvent,
  releaseLock,
  saveState,
} from './store';
import {
  AgentRecord,
  AgentState,
  Inspection,
  ItermSession,
  PsRow,
  RETRY_PROMPTS,
  RolloutSummary,
  ScreenInfo,
  WatchdogConfig,
} from './types';

export function todayStr(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function notify(cfg: WatchdogConfig, title: string, message: string): void {
  logEvent('notify', { title, message });
  if (!cfg.notify) return;
  if (sendNotifyApplet(title, message)) return;
  // 回退：osascript 的通知会被 macOS 归属到「脚本编辑器」，仅在 applet 不可用时兜底。
  const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`;
  try {
    run('osascript', ['-e', script], { timeout: 10000 });
  } catch {
    // 通知失败不影响主流程
  }
}

export function psTable(): PsRow[] {
  const result = run('ps', ['-axo', 'pid=,tty=,command='], { timeout: 5000 });
  const rows: PsRow[] = [];
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match) rows.push({ pid: match[1], tty: match[2], command: match[3] });
  }
  return rows;
}

export function findTuiPid(
  agent: { threadId?: string; tty?: string; runtime?: string },
  table: PsRow[],
  runtimeId?: string,
): { pid: string | null; source: string } {
  const adapter = findRuntime(runtimeId ?? agent.runtime);
  if (!adapter) return { pid: null, source: 'unknown_runtime' };
  return adapter.findPid(agent, table);
}

export interface InspectDeps {
  readScreen?: (uuid: string) => string | null;
  findRollout?: (threadId: string) => string | null;
}

export function inspectAgent(
  agent: AgentRecord,
  cfg: WatchdogConfig,
  sessions: ItermSession[],
  psRows: PsRow[],
  now: number,
  deps: InspectDeps = {},
): Inspection {
  const runtimeId = agentRuntimeId(agent);
  const adapter = findRuntime(runtimeId);
  if (!adapter) {
    const empty: RolloutSummary = {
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
    const emptyScreen: ScreenInfo = {
      running: false,
      idle: false,
      inputPending: false,
      errorEvidence: false,
      evidence: '',
      lastPrompt: '',
    };
    return {
      agentId: agent.agentId,
      runtime: runtimeId,
      state: 'unknown',
      pid: null,
      pidSource: 'unknown_runtime',
      sessionCount: 0,
      rollout: empty,
      screen: emptyScreen,
      checkedAt: now,
    };
  }
  const result = adapter.inspect(
    { agent, cfg, sessions, psRows, now },
    {
      readScreen: deps.readScreen ?? itermReadScreen,
      findSession: deps.findRollout,
    },
  );
  return { agentId: agent.agentId, runtime: runtimeId, ...result };
}

export interface Decision {
  action: 'skip' | 'retry';
  reason: string;
  turnId?: string;
}

export function decide(
  agent: AgentRecord,
  inspection: Inspection,
  agentState: AgentState,
  cfg: WatchdogConfig,
  now: number,
  options: { manual?: boolean; force?: boolean } = {},
): Decision {
  if (agent.paused) return { action: 'skip', reason: 'paused' };
  const adapter = findRuntime(agent.runtime);
  // runtime 自己会重试 429 时，aw 不得重复续跑。
  if (adapter?.selfRetries) return { action: 'skip', reason: 'runtime_handles_retries' };
  if (inspection.state !== 'aborted_429') {
    return { action: 'skip', reason: `state=${inspection.state}` };
  }
  if (inspection.screen.inputPending) return { action: 'skip', reason: 'input_pending' };
  if (inspection.sessionCount !== 1) return { action: 'skip', reason: 'session_not_unique' };

  const turnId = inspection.rollout.turnId || 'unknown';
  const day = todayStr();
  if (agentState.dailyDate !== day) {
    agentState.dailyDate = day;
    agentState.dailyCount = 0;
  }
  if (agentState.retryTurnId !== turnId) {
    agentState.retryTurnId = turnId;
    agentState.retryCountTurn = 0;
    agentState.abortDetectedAt = now;
    agentState.lastSentTurnId = null;
    agentState.sendConfirmDeadline = null;
  }

  if (agentState.lastSentTurnId === turnId && !options.force) {
    return { action: 'skip', reason: 'already_retried_this_turn' };
  }
  if ((agentState.retryCountTurn ?? 0) >= cfg.maxRetriesPerTurn && !options.force) {
    return { action: 'skip', reason: 'turn_budget_exhausted' };
  }
  if ((agentState.dailyCount ?? 0) >= cfg.maxRetriesPerDay && !options.force) {
    return { action: 'skip', reason: 'daily_budget_exhausted' };
  }

  if (!options.manual && !options.force) {
    const backoff = cfg.backoffSeconds.length > 0 ? cfg.backoffSeconds : [60];
    const idx = Math.min(agentState.retryCountTurn ?? 0, backoff.length - 1);
    const delay = Math.max(cfg.graceSeconds, backoff[idx]);
    const elapsed = now - (agentState.abortDetectedAt ?? now);
    if (elapsed < delay) {
      return { action: 'skip', reason: `cooldown_${Math.round(delay - elapsed)}s` };
    }
  }

  return { action: 'retry', reason: '', turnId };
}

export function applyStateTransition(
  state: AgentState,
  inspection: Inspection,
  now: number,
  cfg: WatchdogConfig,
  agent: AgentRecord,
): void {
  const previous = state.lastState;
  if (previous !== inspection.state) {
    state.lastState = inspection.state;
    state.lastStateSince = now;
    state.lastAlertSignature = null;
  }
  state.lastCheckAt = now;
  state.lastTurnId = inspection.rollout.turnId || '';
  state.pid = inspection.pid;

  const abnormal = new Set([
    'process_missing',
    'session_missing',
    'uuid_ambiguous',
    'screen_unreadable',
    'rollout_missing',
    'aborted_other',
  ]);
  if (abnormal.has(inspection.state)) {
    const signature = `${inspection.state}:${state.lastTurnId}`;
    if (state.lastAlertSignature !== signature) {
      state.lastAlertSignature = signature;
      notify(cfg, 'Agent Watchdog', `${agent.agentId} 状态异常：${inspection.state}`);
      logEvent('alert', {
        agentId: agent.agentId,
        state: inspection.state,
        evidence: inspection.screen.evidence,
      });
    }
  }
}

export function maybeConfirmSend(
  state: AgentState,
  inspection: Inspection,
  cfg: WatchdogConfig,
  now: number,
  agent: AgentRecord,
): void {
  const deadline = state.sendConfirmDeadline;
  if (!deadline || now < deadline) return;
  const started = inspection.rollout.lastTaskStartedTs || 0;
  if (started > (state.lastRetryAt ?? 0)) {
    state.sendConfirmDeadline = null;
    state.sendConfirmedAt = now;
    logEvent('send_confirmed', { agentId: agent.agentId });
  } else {
    state.sendConfirmDeadline = null;
    notify(cfg, 'Agent Watchdog', `${agent.agentId} 续跑指令发送后未确认启动`);
    logEvent('send_not_confirmed', { agentId: agent.agentId });
  }
}

export function performSend(
  agent: AgentRecord,
  inspection: Inspection,
  state: AgentState,
  cfg: WatchdogConfig,
  now: number,
): boolean {
  const adapter = findRuntime(agent.runtime);
  const prompt = adapter
    ? adapter.retryPrompt(agent.role)
    : agent.role === 'main'
      ? RETRY_PROMPTS.main
      : RETRY_PROMPTS.sub;
  let ok: boolean;
  try {
    ok = adapter ? adapter.sendPrompt(agent.sessionUuid, prompt) : false;
  } catch {
    ok = false;
  }
  if (!ok) {
    notify(cfg, 'Agent Watchdog', `${agent.agentId} 续跑发送失败`);
    logEvent('send_failed', { agentId: agent.agentId });
    return false;
  }
  state.lastSentTurnId = inspection.rollout.turnId || 'unknown';
  state.retryCountTurn = (state.retryCountTurn ?? 0) + 1;
  state.dailyDate = todayStr();
  state.dailyCount = (state.dailyCount ?? 0) + 1;
  state.lastRetryAt = now;
  state.sendConfirmDeadline = now + cfg.confirmSeconds;
  state.lastState = 'retry_sent';
  logEvent('retry_sent', {
    agentId: agent.agentId,
    turnId: state.lastSentTurnId,
    attempt: state.retryCountTurn,
    role: agent.role,
  });
  notify(
    cfg,
    'Agent Watchdog',
    `${agent.agentId} 检测到 429，已自动补发续跑（第 ${state.retryCountTurn} 次）`,
  );
  return true;
}

export interface CheckResultItem {
  agentId: string;
  state: string;
  action: string;
  reason: string;
  evidence: string;
}

export interface CheckOutcome {
  skipped: boolean;
  checkedAt: number;
  results: CheckResultItem[];
}

export function runCheck(options: { dryRun?: boolean } = {}): CheckOutcome {
  const now = Date.now() / 1000;
  if (!acquireLock()) {
    return { skipped: true, checkedAt: now, results: [] };
  }
  try {
    const cfg = loadWatchdogConfig();
    const registry = loadRegistry();
    const state = loadState();
    const sessions = listSessionsSafe();
    const psRows = psTable();
    const results: CheckResultItem[] = [];

    for (const agentId of Object.keys(registry.agents).sort()) {
      const agent = registry.agents[agentId];
      if (!state.agents[agentId]) state.agents[agentId] = {};
      const st = state.agents[agentId];
      const inspection = inspectAgent(agent, cfg, sessions, psRows, now);
      applyStateTransition(st, inspection, now, cfg, agent);
      maybeConfirmSend(st, inspection, cfg, now, agent);
      const decision = decide(agent, inspection, st, cfg, now);
      if (decision.action === 'retry') {
        if (!options.dryRun) performSend(agent, inspection, st, cfg, now);
        else
          logEvent('retry_dry_run', {
            agentId,
            turnId: decision.turnId ?? '',
          });
      }
      results.push({
        agentId,
        state: inspection.state,
        action: decision.action,
        reason: decision.reason,
        evidence: inspection.screen.evidence,
      });
    }

    if (!options.dryRun) saveState(state);
    return { skipped: false, checkedAt: now, results };
  } finally {
    releaseLock();
  }
}

function listSessionsSafe(): ItermSession[] {
  try {
    return listItermSessions();
  } catch {
    return [];
  }
}
