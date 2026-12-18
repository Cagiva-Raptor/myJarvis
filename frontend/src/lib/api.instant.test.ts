import { afterEach, describe, expect, it, vi } from 'vitest';
import { tryInstantCommand } from './api';

describe('tryInstantCommand', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('gives up after about 3 seconds when the server is slow', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    );
    const start = Date.now();
    const result = await tryInstantCommand('scroll down');
    const elapsed = Date.now() - start;
    expect(result.matched).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(2800);
    expect(elapsed).toBeLessThan(4000);
  }, 10000);

  it('returns at once when the server is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    const start = Date.now();
    const result = await tryInstantCommand('scroll down');
    expect(result.matched).toBe(false);
    expect(Date.now() - start).toBeLessThan(500);
  });
});
