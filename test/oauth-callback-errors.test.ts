import type { AuthInteraction, AuthPrompt } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mock } from 'vitest';

import { collectAuthCode, resolveManualCode } from '../index';

/**
 * Build an `AuthInteraction` mock. `notify` defaults to a no-op (fire-and-
 * forget per the `AuthInteraction` contract), `prompt` defaults to resolving
 * the `text` fallback with `'fallback-code'` and hanging the `manual_code`
 * race so the callback server / timeout decides. Spies are returned for
 * assertions.
 */
function mockInteraction(
  overrides: {
    notify?: Mock;
    manualCode?: (prompt: AuthPrompt) => Promise<string>;
    text?: (prompt: AuthPrompt) => Promise<string>;
  } = {},
): AuthInteraction & { notify: Mock; prompt: Mock } {
  const notify = overrides.notify ?? vi.fn();
  const prompt = vi.fn((p: AuthPrompt): Promise<string> => {
    if (p.type === 'manual_code') {
      return (overrides.manualCode ?? (() => new Promise(() => {})))(p);
    }
    return (overrides.text ?? (() => Promise.resolve('fallback-code')))(p);
  });
  return { notify, prompt };
}

describe('OAuth Callback Error Handling', () => {
  let originalEnvironment: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnvironment = { ...process.env };
    process.env.BERGET_OAUTH_TIMEOUT_MS = '500';
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnvironment;
    vi.restoreAllMocks();
  });

  // --- A throwing notify (sync) propagates out of collectAuthCode ---

  test('collectAuthCode propagates sync throw from notify', async () => {
    const mockServer = {
      cancelWait: vi.fn(),
      close: vi.fn(),
      waitForCode: vi.fn().mockResolvedValue(null),
    };

    const mockServerFactory = vi.fn().mockResolvedValue(mockServer);

    const interaction = mockInteraction({
      notify: vi.fn(() => {
        throw new Error('UI framework error displaying URL');
      }),
    });

    await expect(
      collectAuthCode(interaction, 'https://auth.berget.ai', 'test-state', mockServerFactory),
    ).rejects.toThrow('UI framework error displaying URL');
    expect(mockServer.close).toHaveBeenCalled();
  });

  test('collectAuthCode propagates EADDRINUSE from startCallbackServer', async () => {
    const mockServerFactory = vi
      .fn()
      .mockRejectedValue(
        new Error('Port 8787 is already in use. Close other applications using this port.'),
      );

    const interaction = mockInteraction();

    await expect(
      collectAuthCode(interaction, 'https://auth.berget.ai', 'test-state', mockServerFactory),
    ).rejects.toThrow('Port 8787 is already in use');
  });

  // --- `notify` is fire-and-forget per the AuthInteraction contract: an
  // async rejection inside `notify` is the caller's concern, not
  // collectAuthCode's. collectAuthCode must not surface it as its own
  // rejection (the legacy `onAuth` was awaited; `notify` is not). ---

  test('collectAuthCode does not surface an async notify rejection as its own (notify is fire-and-forget)', async () => {
    const mockServer = {
      cancelWait: vi.fn(),
      close: vi.fn(),
      waitForCode: vi.fn().mockResolvedValue(null),
    };

    const mockServerFactory = vi.fn().mockResolvedValue(mockServer);

    // Swallow the unhandled rejection that the fire-and-forget notify would
    // otherwise produce, so it does not fail the test run.
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const notify = vi.fn(() => {
      // An async failure in the UI layer — surfaces as an unhandled rejection,
      // NOT as collectAuthCode's rejection.
      void Promise.reject(new Error('Async auth UI failure'));
    });

    const interaction = mockInteraction({
      notify,
      // The text fallback resolves so collectAuthCode completes.
      text: () => Promise.resolve('fallback-code'),
    });

    try {
      const code = await collectAuthCode(
        interaction,
        'https://auth.berget.ai',
        'test-state',
        mockServerFactory,
      );
      // collectAuthCode resolves via the text fallback, not by surfacing the
      // notify rejection.
      expect(code).toBe('fallback-code');
      expect(mockServer.close).toHaveBeenCalled();
      // Drain the microtask queue so the unhandled rejection is recorded.
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejections).toHaveLength(1);
      expect(String(rejections[0])).toContain('Async auth UI failure');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // --- The manual_code prompt (legacy onManualCodeInput) times out ---

  test('resolveManualCode times out when the manual_code prompt never resolves', async () => {
    const mockServer = {
      cancelWait: vi.fn(),
      close: vi.fn(),
      waitForCode: vi.fn().mockResolvedValue(null),
    };

    const interaction = mockInteraction({
      manualCode: (): Promise<string> => new Promise(() => {}),
    });

    process.env.BERGET_OAUTH_TIMEOUT_MS = '100';

    const code = await resolveManualCode(mockServer, interaction);
    expect(code).toBeNull();
    expect(mockServer.cancelWait).toHaveBeenCalled();
  });

  // --- Invariant: the .catch on the concurrent manual promise means a late
  // manual_code rejection (settling after the callback won) does not surface
  // as an unhandled rejection. ---

  test('resolveManualCode does not emit an unhandled rejection when the manual_code prompt rejects after a callback win', async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let rejectManual!: (error: Error) => void;
    const mockServer = {
      cancelWait: vi.fn(),
      close: vi.fn(),
      waitForCode: vi.fn().mockResolvedValue({ code: 'callback-code' }),
    };

    const interaction = mockInteraction({
      manualCode: () =>
        new Promise<string>((_resolve, reject) => {
          rejectManual = reject;
        }),
    });

    try {
      const code = await resolveManualCode(mockServer, interaction);
      expect(code).toBe('callback-code');

      // The late rejection arrives after resolveManualCode returned.
      rejectManual(new Error('late manual failure'));
      // Let the microtask queue drain so the .catch would run.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // --- callback server cleanup on manual prompt hang ---

  test('resolveManualCode timeout still allows callbackServer.close() to work', async () => {
    let serverClosed = false;

    const mockServer = {
      cancelWait: vi.fn(),
      close: vi.fn(() => {
        serverClosed = true;
      }),
      waitForCode: vi.fn().mockResolvedValue(null),
    };

    const interaction = mockInteraction({
      manualCode: (): Promise<string> => new Promise(() => {}),
    });

    process.env.BERGET_OAUTH_TIMEOUT_MS = '100';

    const code = await resolveManualCode(mockServer, interaction);
    expect(code).toBeNull();
    expect(mockServer.cancelWait).toHaveBeenCalled();

    // Simulate what collectAuthCode finally block does
    mockServer.close();
    expect(serverClosed).toBe(true);
  });

  // --- Verify the text fallback prompt still works when everything else fails ---

  test('collectAuthCode falls back to the text prompt after callback server timeout', async () => {
    const mockServer = {
      cancelWait: vi.fn(),
      close: vi.fn(),
      waitForCode: vi.fn().mockResolvedValue(null),
    };

    const mockServerFactory = vi.fn().mockResolvedValue(mockServer);

    const interaction = mockInteraction({
      text: () => Promise.resolve('prompt-code'),
    });

    const code = await collectAuthCode(
      interaction,
      'https://auth.berget.ai',
      'test-state',
      mockServerFactory,
    );
    expect(code).toBe('prompt-code');
  });

  // --- Abort handling: cancellation settles promptly and skips fallback prompts ---

  test('collectAuthCode rejects and closes the server when aborted while waiting', async () => {
    const controller = new AbortController();
    let settleWait!: (value: null) => void;
    const waiting = new Promise<null>((resolve) => {
      settleWait = resolve;
    });
    const mockServer = {
      cancelWait: vi.fn(() => {
        settleWait(null);
      }),
      close: vi.fn(),
      waitForCode: vi.fn(() => waiting),
    };
    const mockServerFactory = vi.fn().mockResolvedValue(mockServer);
    const interaction = {
      ...mockInteraction({ manualCode: () => new Promise(() => {}) }),
      signal: controller.signal,
    };

    const pending = collectAuthCode(
      interaction,
      'https://auth.berget.ai',
      'test-state',
      mockServerFactory,
    );
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();

    await expect(pending).rejects.toThrow('Login cancelled');
    expect(mockServer.close).toHaveBeenCalled();
    expect(interaction.prompt).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'text' }));
  });

  test('collectAuthCode rejects before starting the server when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const mockServerFactory = vi.fn();
    const interaction = {
      ...mockInteraction(),
      signal: controller.signal,
    };

    await expect(
      collectAuthCode(interaction, 'https://auth.berget.ai', 'test-state', mockServerFactory),
    ).rejects.toThrow('Login cancelled');
    expect(mockServerFactory).not.toHaveBeenCalled();
  });

  test('resolveManualCode clears its timeout after a manual code wins', async () => {
    vi.useFakeTimers();
    try {
      process.env.BERGET_OAUTH_TIMEOUT_MS = '1000';
      const mockServer = {
        cancelWait: vi.fn(),
        close: vi.fn(),
        waitForCode: vi.fn().mockResolvedValue(null),
      };
      const interaction = mockInteraction({ manualCode: () => Promise.resolve('manual-code') });

      const code = await resolveManualCode(mockServer, interaction);

      expect(code).toBe('manual-code');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('invalid BERGET_OAUTH_TIMEOUT_MS falls back to the default timeout', async () => {
    vi.useFakeTimers();
    try {
      process.env.BERGET_OAUTH_TIMEOUT_MS = 'not-a-number';
      const mockServer = {
        cancelWait: vi.fn(),
        close: vi.fn(),
        waitForCode: vi.fn().mockResolvedValue(null),
      };
      const interaction = mockInteraction({ manualCode: () => new Promise(() => {}) });

      let settled = false;
      const pending = resolveManualCode(mockServer, interaction).then((code) => {
        settled = true;
        return code;
      });

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
