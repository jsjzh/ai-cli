import { describe, expect, it } from 'vitest';
import { isVersionRequest } from '../src/utils/cli-args';

describe('cli args', () => {
  it('recognizes only a top-level version flag', () => {
    expect(isVersionRequest(['--version'])).toBe(true);
    expect(isVersionRequest(['-v'])).toBe(true);
    expect(isVersionRequest(['aw', 'pane', '--version', '1.0.0'])).toBe(false);
    expect(isVersionRequest(['aw', 'pane', '-v', '1.0.0'])).toBe(false);
  });
});
