import { run } from '../exec';
import { ItermSession } from './types';

const UUID_RE = /^[0-9A-Fa-f-]{8,64}$/;

export function assertSafeUuid(uuid: string): string {
  if (!UUID_RE.test(uuid)) {
    throw new Error(`非法 iTerm session UUID：${uuid}`);
  }
  return uuid;
}

export function escapeAppleScript(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** 生成可安全嵌入 AppleScript 的字符串表达式，控制字符使用 character id。 */
export function appleScriptString(value: string): string {
  const chunks: string[] = [];
  let buffer = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20) {
      if (buffer) {
        chunks.push(JSON.stringify(buffer));
        buffer = '';
      }
      chunks.push(`(character id ${code})`);
    } else {
      buffer += ch;
    }
  }
  if (buffer) chunks.push(JSON.stringify(buffer));
  return chunks.length > 0 ? chunks.join(' & ') : '""';
}

export function currentItermSessionUuid(): string {
  const raw = process.env.ITERM_SESSION_ID ?? '';
  return raw.split(':').pop()?.trim() ?? '';
}

export function osascript(script: string, timeoutSeconds = 15): string {
  const result = run('osascript', ['-e', script], { timeout: timeoutSeconds * 1000 });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'osascript failed').trim());
  }
  return result.stdout;
}

const ITERM_LIST_SCRIPT = `
set out to ""
tell application "iTerm"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        set out to out & (id of s) & "|" & (tty of s) & linefeed
      end repeat
    end repeat
  end repeat
end tell
return out
`;

export function listItermSessions(): ItermSession[] {
  const raw = osascript(ITERM_LIST_SCRIPT);
  const sessions: ItermSession[] = [];
  for (const line of raw.split('\n')) {
    const index = line.indexOf('|');
    if (index <= 0) continue;
    const uuid = line.slice(0, index).trim();
    if (uuid) sessions.push({ uuid, tty: line.slice(index + 1).trim() });
  }
  return sessions;
}

export function liveSessionUuids(): Set<string> | null {
  try {
    return new Set(listItermSessions().map((s) => s.uuid));
  } catch {
    return null;
  }
}

export function readScreen(uuid: string): string | null {
  const safe = assertSafeUuid(uuid);
  const script = `
tell application "iTerm"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if id of s is "${safe}" then
          return contents of s
        end if
      end repeat
    end repeat
  end repeat
  return missing value
end tell
`;
  try {
    const out = osascript(script, 20);
    if (out.trim() === '' || out.trim() === 'missing value') return null;
    return out;
  } catch {
    return null;
  }
}

export function buildSendTextScript(uuid: string, text: string): string {
  const safe = assertSafeUuid(uuid);
  const chars = [...text];
  const controlOnly = chars.length > 0 && chars.every((ch) => (ch.codePointAt(0) ?? 0) < 0x20);
  const submit = controlOnly
    ? ''
    : '          delay 0.3\n          tell s to write text "" newline yes';
  return `
set hits to 0
tell application "iTerm"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if id of s is "${safe}" then set hits to hits + 1
      end repeat
    end repeat
  end repeat
  if hits is not 1 then return hits
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if id of s is "${safe}" then
          tell s to write text ${appleScriptString(text)}
${submit}
        end if
      end repeat
    end repeat
  end repeat
end tell
return hits
`;
}

export function sendText(uuid: string, text: string): boolean {
  const script = buildSendTextScript(uuid, text);
  try {
    return osascript(script).trim() === '1';
  } catch {
    return false;
  }
}

/**
 * main-top 布局：第 1 个在主 Agent 占顶部整行，其余在下面一行从左到右排列。
 * 最多 8 个分屏。
 */
export function paneLayoutBody(count: number): string | null {
  if (count < 1 || count > 8) return null;
  const parts = ['  set out to id of current session of w'];
  if (count >= 2) {
    parts.push(
      '  tell current session of w\n' +
        '    set target to id of (split horizontally with default profile)\n' +
        '  end tell\n' +
        '  set out to out & linefeed & target',
    );
  }
  if (count >= 3) {
    parts.push(
      '  repeat with i from 3 to ' +
        count +
        '\n' +
        '    set cur to missing value\n' +
        '    repeat with t in tabs of w\n' +
        '      repeat with s in sessions of t\n' +
        '        if id of s is target then set cur to s\n' +
        '      end repeat\n' +
        '    end repeat\n' +
        '    tell cur to select\n' +
        '    tell current session of w\n' +
        '      set target to id of (split vertically with default profile)\n' +
        '    end tell\n' +
        '    set out to out & linefeed & target\n' +
        '  end repeat',
    );
  }
  return parts.join('\n');
}

/** 在当前 iTerm 窗口新建 tab，并按 main-top 布局拆分。 */
export function createTabScript(count: number): string | null {
  const body = paneLayoutBody(count);
  if (body === null) return null;
  return (
    'tell application "iTerm"\n' +
    '  set targetWindow to current window\n' +
    '  tell targetWindow\n' +
    '    create tab with default profile\n' +
    '  end tell\n' +
    '  set w to targetWindow\n' +
    body +
    '\n  return out\n' +
    'end tell\n'
  );
}

/** 在 anchor 所在的 tab 里，对最后一个分屏再拆一个垂直分屏。 */
export function createSplitScript(anchorUuid: string): string {
  const safe = assertSafeUuid(anchorUuid);
  return `
tell application "iTerm"
  set targetTab to missing value
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if id of s is "${safe}" then set targetTab to t
      end repeat
    end repeat
  end repeat
  if targetTab is missing value then return ""
  set lastS to last item of (sessions of targetTab)
  tell lastS to select
  tell current session of targetTab
    return id of (split vertically with default profile)
  end tell
end tell
`;
}
