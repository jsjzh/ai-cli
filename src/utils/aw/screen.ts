import { ScreenInfo, WatchdogConfig } from './types';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export function tailLines(text: string, count: number): string[] {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '');
  return lines.slice(-count);
}

export function classifyScreen(screen: string, cfg: WatchdogConfig): ScreenInfo {
  const empty: ScreenInfo = {
    running: false,
    idle: false,
    inputPending: false,
    errorEvidence: false,
    evidence: '',
    lastPrompt: '',
  };
  if (!screen) return empty;

  const recent = tailLines(screen, 30);
  const lowered = recent.join('\n').toLowerCase();
  const running = lowered.includes('working (') || lowered.includes('esc to interrupt');
  const idle = lowered.includes('ask codex to do anything');

  let inputPending = false;
  let lastPrompt = '';
  for (const line of tailLines(screen, 60).reverse()) {
    const match = /›\s*(.*)$/.exec(line);
    if (match) {
      lastPrompt = match[1].trim();
      if (lastPrompt && !lastPrompt.toLowerCase().includes('ask codex to do anything')) {
        inputPending = true;
      }
      break;
    }
  }

  let evidence = '';
  let errorEvidence = false;
  const window = tailLines(screen, 12).join('\n');
  for (const pattern of cfg.errorPatterns) {
    const match = new RegExp(pattern, 'i').exec(window);
    if (match) {
      errorEvidence = true;
      evidence = match[0].slice(0, 200);
      break;
    }
  }

  return {
    running,
    idle,
    inputPending,
    errorEvidence,
    evidence,
    lastPrompt: lastPrompt.slice(0, 200),
  };
}

/** Qoder CN CLI 的屏幕状态：运行提示、空输入占位和输入框提示符都与 Codex 不同。 */
export function classifyQoderScreen(screen: string, cfg: WatchdogConfig): ScreenInfo {
  const empty: ScreenInfo = {
    running: false,
    idle: false,
    inputPending: false,
    errorEvidence: false,
    evidence: '',
    lastPrompt: '',
  };
  if (!screen) return empty;

  const recent = tailLines(screen, 30);
  const recentText = recent.join('\n');
  const lowered = recentText.toLowerCase();
  const running =
    lowered.includes('generating...') ||
    lowered.includes('thinking...') ||
    lowered.includes('esc to cancel') ||
    lowered.includes('resuming session') ||
    lowered.includes('trying to reach') ||
    lowered.includes('waiting for model availability') ||
    lowered.includes('continuing request') ||
    lowered.includes('model queued') ||
    lowered.includes('waiting for user confirmation') ||
    lowered.includes('taking a bit longer') ||
    /\|\s*working(?:\b|\.)/i.test(recentText);
  const idle =
    lowered.includes('type your message or @path/to/file') || /\|\s*ready\b/i.test(recentText);

  let inputPending = false;
  let lastPrompt = '';
  for (const line of tailLines(screen, 12).reverse()) {
    // 输入框在默认模式以 `>` 开头，YOLO / bypass_permissions 模式以 `*` 开头。
    const match = /^(?:[│|]\s*)?[>*]\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const prompt = match[1].trim();
    // 占位符说明当前输入框为空；命中的是当前输入行，不再向上找历史消息。
    if (!prompt || prompt.toLowerCase().includes('type your message or @path/to/file')) {
      break;
    }
    lastPrompt = prompt;
    inputPending = true;
    break;
  }

  let evidence = '';
  let errorEvidence = false;
  const window = tailLines(screen, 12).join('\n');
  for (const pattern of cfg.errorPatterns) {
    const match = new RegExp(pattern, 'i').exec(window);
    if (match) {
      errorEvidence = true;
      evidence = match[0].slice(0, 200);
      break;
    }
  }

  return {
    running,
    idle,
    inputPending,
    errorEvidence,
    evidence,
    lastPrompt: lastPrompt.slice(0, 200),
  };
}
