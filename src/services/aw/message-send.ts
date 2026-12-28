import fs from 'fs';
import pc from 'picocolors';
import { SEND_DEFAULT_WAIT_SECONDS, sendAgentMessage } from '../../utils/aw/communication';
import { AW_JSON_SCHEMA_VERSION, emitJson, isoFromSeconds } from '../../utils/aw/json';
import { getErrorMessage } from '../../utils/exec';
import { expandHome } from '../../utils/aw/paths';
import { loadRegistry } from '../../utils/aw/store';
import { parseSecondsFlag } from '../../utils/aw/wait';
import { parseArgs, requireWorkspace } from '../../utils/aw/workspace';

const USAGE =
  '用法：cli aw message send <agentId> (--text <text> | --file <path>) [--wait] [--timeout <s>] [--json]';

export default async function messageSend(args: string[] = []): Promise<void> {
  const workspace = await requireWorkspace();
  const { positional, flags } = parseArgs(args);
  const json = Boolean(flags.json);
  const log = (text: string): void => {
    if (json) console.error(text);
    else console.log(text);
  };

  const agentId = positional[0];
  const fail = (code: string, message: string): void => {
    if (json) {
      emitJson({
        schemaVersion: AW_JSON_SCHEMA_VERSION,
        agentId: agentId ?? null,
        status: 'error',
        error: { code, message },
      });
    } else {
      console.log(pc.red(`✖ ${message}`));
    }
    process.exitCode = 1;
  };

  if (!agentId) {
    fail('missing_agent', USAGE);
    return;
  }
  const hasText = typeof flags.text === 'string';
  const hasFile = typeof flags.file === 'string';
  if (hasText === hasFile) {
    fail('invalid_args', `--text 与 --file 必须二选一。${USAGE}`);
    return;
  }

  let text: string;
  if (hasText) {
    text = String(flags.text);
  } else {
    const file = expandHome(String(flags.file));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      fail('file_not_found', `找不到消息文件：${file}`);
      return;
    }
    text = fs.readFileSync(file, 'utf8');
  }
  if (!text.trim()) {
    fail('empty_text', '发送内容不能为空。');
    return;
  }

  const timeoutSeconds = parseSecondsFlag(flags.timeout, SEND_DEFAULT_WAIT_SECONDS, 0);
  if (timeoutSeconds === null) {
    fail('invalid_flag', '--timeout 必须是非负整数秒（0 表示不设上限）。');
    return;
  }

  const agent = loadRegistry().agents[agentId];
  if (!agent) {
    fail('agent_not_found', `找不到 Agent 登记：${agentId}`);
    return;
  }

  let result: Awaited<ReturnType<typeof sendAgentMessage>>;
  try {
    result = await sendAgentMessage(agent, text, {
      waitForIdle: Boolean(flags.wait),
      timeoutSeconds,
      workspace,
      onProgress: (message) => log(pc.dim(message)),
    });
  } catch (error) {
    fail('send_failed', `发送消息失败：${getErrorMessage(error)}`);
    return;
  }

  const ok = result.status === 'sent';
  if (json) {
    emitJson({
      schemaVersion: AW_JSON_SCHEMA_VERSION,
      agentId: result.agentId,
      status: result.status,
      state: result.state,
      sentAt: isoFromSeconds(result.sentAt),
      confirmedAt: isoFromSeconds(result.confirmedAt),
      turnId: result.turnId ?? null,
      ...(ok ? {} : { error: { code: result.status, message: result.message } }),
    });
  } else if (ok) {
    console.log(pc.green(`✔ ${result.message}`));
  } else {
    console.log(pc.red(`✖ ${result.message}`));
  }
  if (!ok) process.exitCode = 1;
}
