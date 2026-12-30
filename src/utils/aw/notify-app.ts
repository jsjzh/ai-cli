import fs from 'fs';
import path from 'path';
import { run } from '../exec';
import { awRuntimeDir, homeDir } from './paths';

/** applet 脚本版本：改动 buildNotifyAppletScript 时递增，触发重建。 */
export const NOTIFY_APPLET_VERSION = '1';

const ITERM_BUNDLE_ID = 'com.googlecode.iterm2';
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

export function notifyAppletPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'aw.app');
}

export function notifyAppletVersionPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'aw-notify.version');
}

export function notifyPayloadPath(home: string = homeDir()): string {
  return path.join(awRuntimeDir(home), 'notify-payload.txt');
}

export function notifyAppletBin(home: string = homeDir()): string {
  return path.join(notifyAppletPath(home), 'Contents', 'MacOS', 'applet');
}

/**
 * 有 payload 文件时发系统通知（第 1 行 title，其余行 message）；没有 payload 说明是用户点了通知，
 * 把 iTerm2 置前。用 applet 发通知是为了让 macOS 把通知归属到 aw，而不是 osascript 的「脚本编辑器」。
 */
export function buildNotifyAppletScript(home: string = homeDir()): string {
  const payload = JSON.stringify(notifyPayloadPath(home));
  return `on run
  try
    set payload to read (POSIX file ${payload}) as «class utf8»
  on error
    try
      do shell script "open -b ${ITERM_BUNDLE_ID}"
    end try
    return
  end try
  set AppleScript's text item delimiters to linefeed
  set parts to text items of payload
  set ttl to item 1 of parts
  set msg to (items 2 thru -1 of parts) as string
  set AppleScript's text item delimiters to ""
  do shell script "rm -f " & quoted form of ${payload}
  display notification msg with title ttl
end run
`;
}

export function buildNotifyPayload(title: string, message: string): string {
  return `${title}\n${message}`;
}

export function notifyAppletReady(home: string = homeDir()): boolean {
  if (!fs.existsSync(notifyAppletBin(home))) return false;
  try {
    return fs.readFileSync(notifyAppletVersionPath(home), 'utf8').trim() === NOTIFY_APPLET_VERSION;
  } catch {
    return false;
  }
}

function setPlistValue(plist: string, key: string, value: string): boolean {
  const set = run('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist], {
    timeout: 5000,
  });
  if (set.status === 0) return true;
  const add = run('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist], {
    timeout: 5000,
  });
  return add.status === 0;
}

/** 生成（或按版本重建）~/.aw/aw.app；任何一步失败都返回 false，由调用方回退 osascript。 */
export function ensureNotifyApplet(home: string = homeDir()): boolean {
  if (notifyAppletReady(home)) return true;
  const applet = notifyAppletPath(home);
  try {
    fs.mkdirSync(awRuntimeDir(home), { recursive: true });
    fs.rmSync(applet, { recursive: true, force: true });
    const compiled = run(
      '/usr/bin/osacompile',
      ['-o', applet, '-e', buildNotifyAppletScript(home)],
      { timeout: 30000 },
    );
    if (compiled.status !== 0) return false;

    const plist = path.join(applet, 'Contents', 'Info.plist');
    setPlistValue(plist, 'CFBundleIdentifier', 'com.wireless.aw-notify');
    setPlistValue(plist, 'CFBundleName', 'aw');
    setPlistValue(plist, 'CFBundleDisplayName', 'aw');

    const signed = run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', applet], {
      timeout: 15000,
    });
    if (signed.status !== 0) return false;

    run(LSREGISTER, ['-f', applet], { timeout: 10000 });
    fs.writeFileSync(notifyAppletVersionPath(home), `${NOTIFY_APPLET_VERSION}\n`, 'utf8');
    return notifyAppletReady(home);
  } catch {
    return false;
  }
}

export function sendNotifyApplet(
  title: string,
  message: string,
  home: string = homeDir(),
): boolean {
  const payload = notifyPayloadPath(home);
  try {
    if (!ensureNotifyApplet(home)) return false;
    fs.writeFileSync(payload, buildNotifyPayload(title, message), 'utf8');
    const result = run(notifyAppletBin(home), [], { timeout: 10000 });
    return result.status === 0;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(payload, { force: true });
    } catch {
      // 清理失败不影响主流程
    }
  }
}
