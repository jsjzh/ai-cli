/** 单引号包裹参数，供 `sh -c` / zsh 命令字符串使用。 */
export function shellQuote(value: string): string {
  if (value === '') return "''";
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
