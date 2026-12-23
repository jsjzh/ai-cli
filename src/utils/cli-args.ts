export function isVersionRequest(args: string[]): boolean {
  return args[0] === '--version' || args[0] === '-v';
}
