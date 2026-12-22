function isFullWidth(code: number): boolean {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd))
  );
}

/** 终端显示宽度：全角字符按 2 列，其余按 1 列 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += isFullWidth(ch.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return width;
}

/** 按终端列宽截断文本，超出时尾部加 … */
export function truncateLabel(text: string, maxWidth?: number): string {
  const limit = maxWidth ?? Math.max(20, (process.stdout.columns || 80) - 4);
  if (displayWidth(text) <= limit) return text;
  if (limit <= 1) return '…';
  let acc = 0;
  let out = '';
  for (const ch of text) {
    const w = isFullWidth(ch.codePointAt(0) ?? 0) ? 2 : 1;
    if (acc + w + 1 > limit) break;
    acc += w;
    out += ch;
  }
  return `${out}…`;
}
