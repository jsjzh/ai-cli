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
