export type RepoRole = 'backend' | 'frontend' | 'fullstack' | 'other';
export type AgentRole = 'main' | RepoRole;

export const REPO_ROLES: RepoRole[] = ['backend', 'frontend', 'fullstack', 'other'];

export const REPO_ROLE_LABELS: Record<RepoRole, string> = {
  backend: '后端',
  frontend: '前端',
  fullstack: '前后端一体',
  other: '其他',
};

export const AGENT_ROLE_LABELS: Record<AgentRole, string> = {
  main: '主 Agent',
  ...REPO_ROLE_LABELS,
};

export interface RepoRecord {
  id: string;
  name: string;
  role: RepoRole;
  path: string;
  defaultBranch: string;
  /** v1 旧数据兼容字段；新记录不再写入，也不再展示。 */
  port?: number | null;
}

export interface RepoPlan {
  repoId: string;
  baselineBranch: string;
  branch: string;
  worktreePath: string;
  /** 该仓库子 Agent 的 runtime 覆盖；缺省继承任务的子 Agent 默认 runtime。 */
  runtime?: string;
  createdAt: string;
  cleanedAt?: string;
  mergedAt?: string;
  mergeCommit?: string;
  pushedAt?: string;
}

export interface TaskRecord {
  version: string;
  description: string;
  repos: string[];
  /** 主 Agent 默认 runtime；旧任务缺省按 codex。 */
  mainRuntime?: string;
  /** 子 Agent 默认 runtime；缺省继承 mainRuntime（再缺省按 codex）。 */
  subRuntime?: string;
  createdAt: string;
  doneAt?: string;
  /** v2 任务固定为每个仓库记录 worktree 计划；v1 旧任务没有该字段。 */
  repoPlans?: RepoPlan[];
}

export interface ProjectRecord {
  schemaVersion: 1 | 2;
  id: string;
  displayName: string;
  description: string;
  createdAt: string;
  repos: RepoRecord[];
  tasks: TaskRecord[];
}

export interface AgentWarmup {
  /** pending=准备发送，accepted=已发送待确认/等待预热轮次结束，ready=预热完成，failed=预热失败。 */
  status: 'pending' | 'accepted' | 'ready' | 'failed';
  sentAt?: number;
  confirmedAt?: number;
  error?: string;
}

export interface AgentDispatch {
  id: string;
  kind: 'task';
  status: 'accepted' | 'working' | 'completed' | 'failed';
  project: string;
  version: string;
  repoId: string;
  handoffPath: string;
  briefPath: string;
  reportPath: string;
  topic: string;
  sentAt: number;
  confirmedAt?: number;
}

export interface AgentRecord {
  agentId: string;
  project: string;
  version: string;
  repoId: string;
  role: AgentRole;
  cwd: string;
  parentId: string | null;
  sessionUuid: string;
  tty: string;
  /** runtime 会话 ID（Codex 为 thread id）；旧数据兼容字段名。 */
  threadId: string;
  /** Agent runtime；旧数据缺省按 codex。 */
  runtime?: string;
  branch: string;
  /** 未绑定会话的起始时间（Unix 秒）；自动补绑只接受此后创建的 thread。 */
  bindAfter?: number;
  paused?: boolean;
  /** 新空白子 Agent 的预热状态；旧记录没有该字段（按旧逻辑处理）。 */
  warmup?: AgentWarmup;
  /** 主 Agent 通过 task dispatch 下发的工作；没有该字段表示尚未下发。 */
  dispatch?: AgentDispatch;
  registeredAt: number;
  updatedAt: number;
}

export interface PaneRecord {
  agentId: string;
  project: string;
  version: string;
  repoId: string;
  role: AgentRole;
  runtime?: string;
  sessionUuid: string;
  tty: string;
  cwd: string;
  updatedAt: number;
}

export interface RegistryData {
  version: 1;
  agents: Record<string, AgentRecord>;
}

export interface AgentState {
  lastState?: string;
  lastStateSince?: number;
  lastCheckAt?: number;
  lastTurnId?: string;
  pid?: string | null;
  lastAlertSignature?: string | null;
  dailyDate?: string;
  dailyCount?: number;
  retryTurnId?: string;
  retryCountTurn?: number;
  abortDetectedAt?: number;
  lastSentTurnId?: string | null;
  sendConfirmDeadline?: number | null;
  sendConfirmedAt?: number;
  lastRetryAt?: number;
}

export interface StateData {
  version: 1;
  agents: Record<string, AgentState>;
}

export interface WatchdogConfig {
  pollIntervalSeconds: number;
  graceSeconds: number;
  backoffSeconds: number[];
  maxRetriesPerTurn: number;
  maxRetriesPerDay: number;
  confirmSeconds: number;
  idleStallSeconds: number;
  maxAbortAgeSeconds: number;
  notify: boolean;
  errorPatterns: string[];
}

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  pollIntervalSeconds: 60,
  graceSeconds: 60,
  backoffSeconds: [60, 300, 900],
  maxRetriesPerTurn: 3,
  maxRetriesPerDay: 6,
  confirmSeconds: 30,
  idleStallSeconds: 180,
  maxAbortAgeSeconds: 900,
  notify: true,
  errorPatterns: [
    '(?<!\\d)429(?!\\d).*(error|stream|too many|rate|limit|限流|请求|失败|重试)',
    '(error|stream|too many|rate|limit|限流|请求|失败|重试).*(?<!\\d)429(?!\\d)',
    'too many requests',
    'rate[\\s_-]?limit',
    'usage[\\s_-]?limit',
    'quota',
    'overloaded',
    'retry[\\s_-]?limit',
    'stream error',
    '重试上限',
    '请求过于频繁',
  ],
};

export const RETRY_PROMPTS: Record<'main' | 'sub', string> = {
  main: '上一轮因 429/限流中断。请先核对当前进度与已落盘结果，从断点继续；不要重复已完成工作。',
  sub: '上一轮因 429/限流中断。请先核对任务当前状态和已落盘结果，从断点继续；不要重复已完成工作，完成后写完整回执。',
};

export interface ItermSession {
  uuid: string;
  tty: string;
}

export interface PsRow {
  pid: string;
  tty: string;
  command: string;
}

export interface ScreenInfo {
  running: boolean;
  idle: boolean;
  inputPending: boolean;
  errorEvidence: boolean;
  evidence: string;
  lastPrompt: string;
}

export interface RolloutSummary {
  found: boolean;
  path: string | null;
  turnId: string;
  open: boolean;
  lastEventTs: number;
  lastTaskStartedTs: number;
  lastTaskCompleteTs: number;
  lastEventType: string;
  lastAgentMessage: string;
}

export interface Inspection {
  agentId: string;
  runtime?: string;
  state: string;
  pid: string | null;
  pidSource: string;
  sessionCount: number;
  rollout: RolloutSummary;
  screen: ScreenInfo;
  checkedAt: number;
}
