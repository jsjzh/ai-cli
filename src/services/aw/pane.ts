import { run } from '../../utils/exec';
import { currentItermSessionUuid } from '../../utils/aw/iterm';
import { savePane } from '../../utils/aw/store';
import { normalizeRuntimeId } from '../../utils/aw/runtimes';
import { AgentRole, PaneRecord } from '../../utils/aw/types';
import { parseArgs } from '../../utils/aw/workspace';

const ROLES: AgentRole[] = ['main', 'backend', 'frontend', 'fullstack', 'other'];

export default async function pane(args: string[] = []): Promise<void> {
  const { flags } = parseArgs(args);
  const agentId = typeof flags.id === 'string' ? flags.id : '';
  if (!agentId) {
    console.error('ERROR: 缺少 --id');
    process.exitCode = 2;
    return;
  }
  const uuid = currentItermSessionUuid();
  const raw = process.env.ITERM_SESSION_ID ?? '';
  if (!uuid || !raw) {
    console.error(
      'ERROR: ITERM_SESSION_ID 不在当前 shell 环境里；请在 iTerm 分屏中执行 cli aw pane。',
    );
    process.exitCode = 2;
    return;
  }
  let tty: string;
  try {
    tty = run('tty', [], { inheritStdin: true, timeout: 3000 }).stdout.trim();
  } catch {
    tty = '';
  }
  const role = (
    typeof flags.role === 'string' && ROLES.includes(flags.role as AgentRole) ? flags.role : 'other'
  ) as AgentRole;

  const record: PaneRecord = {
    agentId,
    project: typeof flags.project === 'string' ? flags.project : '',
    version: typeof flags.version === 'string' ? flags.version : '',
    repoId: typeof flags.repo === 'string' ? flags.repo : '',
    role,
    runtime: normalizeRuntimeId(typeof flags.runtime === 'string' ? flags.runtime : ''),
    sessionUuid: uuid,
    tty,
    cwd: process.cwd(),
    updatedAt: Date.now() / 1000,
  };
  savePane(record);
  console.log(JSON.stringify(record, null, 2));
}
