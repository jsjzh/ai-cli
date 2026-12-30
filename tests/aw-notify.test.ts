import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { runMock } = vi.hoisted(() => ({ runMock: vi.fn() }));

vi.mock('../src/utils/exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/exec')>();
  return { ...actual, run: runMock };
});

import {
  buildNotifyAppletScript,
  buildNotifyPayload,
  ensureNotifyApplet,
  notifyAppletBin,
  notifyAppletPath,
  notifyAppletReady,
  notifyPayloadPath,
  sendNotifyApplet,
} from '../src/utils/aw/notify-app';
import { notify } from '../src/utils/aw/watchdog';
import { DEFAULT_WATCHDOG_CONFIG } from '../src/utils/aw/types';

const ok = { status: 0, stdout: '', stderr: '' };
const fail = { status: 1, stdout: '', stderr: 'boom' };

const homes: string[] = [];
function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-notify-'));
  homes.push(dir);
  return dir;
}

/** 模拟 osacompile：把 applet 可执行文件落到 -o 指定位置。 */
function fakeCompile(
  cmd: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  if (cmd === '/usr/bin/osacompile') {
    const out = args[args.indexOf('-o') + 1];
    fs.mkdirSync(path.join(out, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(out, 'Contents', 'MacOS', 'applet'), '');
  }
  return ok;
}

describe('aw notify applet', () => {
  beforeEach(() => {
    runMock.mockReset();
  });

  afterAll(() => {
    for (const dir of homes) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('script reads payload to notify and focuses iTerm2 on click', () => {
    const script = buildNotifyAppletScript('/tmp/h');
    expect(script).toContain('POSIX file "/tmp/h/.aw/notify-payload.txt"');
    expect(script).toContain('display notification msg with title ttl');
    expect(script).toContain('open -b com.googlecode.iterm2');
  });

  it('payload puts title on first line and message after', () => {
    expect(buildNotifyPayload('Agent Watchdog', 'hello')).toBe('Agent Watchdog\nhello');
  });

  it('locates applet and payload under ~/.aw', () => {
    expect(notifyAppletPath('/tmp/h')).toBe('/tmp/h/.aw/aw.app');
    expect(notifyAppletBin('/tmp/h')).toBe('/tmp/h/.aw/aw.app/Contents/MacOS/applet');
    expect(notifyPayloadPath('/tmp/h')).toBe('/tmp/h/.aw/notify-payload.txt');
  });

  it('reports ready only after applet and version marker exist', () => {
    const home = tempHome();
    expect(notifyAppletReady(home)).toBe(false);
    fs.mkdirSync(path.dirname(notifyAppletBin(home)), { recursive: true });
    fs.writeFileSync(notifyAppletBin(home), '');
    fs.mkdirSync(path.join(home, '.aw'), { recursive: true });
    fs.writeFileSync(path.join(home, '.aw', 'aw-notify.version'), '1\n');
    expect(notifyAppletReady(home)).toBe(true);
  });

  it('builds applet with aw identity and registers it', () => {
    const home = tempHome();
    runMock.mockImplementation(fakeCompile);
    expect(ensureNotifyApplet(home)).toBe(true);
    const commands = runMock.mock.calls.map((call) => call[0]);
    expect(commands).toContain('/usr/bin/osacompile');
    expect(commands).toContain('/usr/libexec/PlistBuddy');
    expect(commands).toContain('/usr/bin/codesign');
    expect(commands.some((cmd) => String(cmd).endsWith('lsregister'))).toBe(true);
    expect(notifyAppletReady(home)).toBe(true);
  });

  it('returns false when osacompile fails', () => {
    const home = tempHome();
    runMock.mockReturnValue(fail);
    expect(ensureNotifyApplet(home)).toBe(false);
    expect(notifyAppletReady(home)).toBe(false);
  });

  it('writes payload, runs applet and cleans payload afterwards', () => {
    const home = tempHome();
    let seenPayload = '';
    runMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === notifyAppletBin(home)) {
        seenPayload = fs.readFileSync(notifyPayloadPath(home), 'utf8');
        return ok;
      }
      return fakeCompile(cmd, args);
    });
    expect(sendNotifyApplet('Agent Watchdog', 'hello', home)).toBe(true);
    const appletCall = runMock.mock.calls.find((call) => call[0] === notifyAppletBin(home));
    expect(appletCall?.[1]).toEqual([]);
    expect(seenPayload).toBe('Agent Watchdog\nhello');
    expect(fs.existsSync(notifyPayloadPath(home))).toBe(false);
  });

  it('returns false when the applet exits non-zero', () => {
    const home = tempHome();
    runMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === notifyAppletBin(home)) return fail;
      return fakeCompile(cmd, args);
    });
    expect(sendNotifyApplet('Agent Watchdog', 'hello', home)).toBe(false);
    expect(fs.existsSync(notifyPayloadPath(home))).toBe(false);
  });

  it('notify falls back to osascript when the applet cannot be built', () => {
    const home = tempHome();
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      runMock.mockReturnValue(fail);
      notify({ ...DEFAULT_WATCHDOG_CONFIG, notify: true }, 'Agent Watchdog', 'hello');
      const osascript = runMock.mock.calls.find((call) => call[0] === 'osascript');
      expect(osascript).toBeTruthy();
      expect(String(osascript?.[1]?.[1])).toContain(
        'display notification "hello" with title "Agent Watchdog"',
      );
    } finally {
      process.env.HOME = prevHome;
    }
  });

  it('notify is silent when cfg.notify is false', () => {
    const home = tempHome();
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      runMock.mockReturnValue(ok);
      notify({ ...DEFAULT_WATCHDOG_CONFIG, notify: false }, 'Agent Watchdog', 'hello');
      expect(runMock).not.toHaveBeenCalled();
    } finally {
      process.env.HOME = prevHome;
    }
  });
});
