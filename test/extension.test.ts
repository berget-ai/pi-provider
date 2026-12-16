import type { ModelsStoreEntry, Provider } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { resolveInputUrl } from '../index';

describe('Extension Entry Point', () => {
  let originalFetch: typeof globalThis.fetch;
  let originalEnvironment: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnvironment = { ...process.env };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnvironment;
  });

  test('registerProvider is called with correct provider', async () => {
    process.env.BERGET_INFERENCE_URL = 'https://test-inference.berget.ai';
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    globalThis.fetch = (): Promise<Response> => {
      return Promise.resolve(
        Response.json(
          {
            models: [
              {
                contextWindow: 128_000,
                id: 'meta-llama/Llama-3.3-70B-Instruct',
                inputPricePerToken: 0.000_000_3,
                outputPricePerToken: 0.000_001_5,
              },
            ],
          },
          { headers: { 'Content-Type': 'application/json' }, status: 200 },
        ),
      );
    };

    let capturedProvider: null | Provider = null;

    const mockPi = {
      // object-form: registerProvider(provider: Provider)
      registerProvider: (provider: Provider): void => {
        capturedProvider = provider;
      },
    };

    const { default: extension } = await import('../index');
    await extension(mockPi as ExtensionAPI);

    expect(capturedProvider).not.toBeNull();
    expect(capturedProvider!.id).toBe('berget');
    expect(capturedProvider!.name).toBe('Berget AI');
    expect(capturedProvider!.baseUrl).toBe('https://test-inference.berget.ai');
    // createProvider exposes the catalog via getModels(); the startup fetch
    // populated the baseline list.
    expect(typeof capturedProvider!.getModels).toBe('function');
    const models = capturedProvider!.getModels();
    expect(models).toHaveLength(1);
    expect(models[0].id).toBe('meta-llama/Llama-3.3-70B-Instruct');
    expect(models[0].compat).toEqual({ supportsDeveloperRole: false });
    expect(models[0].api).toBe('openai-completions');
    expect(models[0].provider).toBe('berget');
    // Both auth paths are wired.
    expect(capturedProvider!.auth.apiKey).toBeDefined();
    expect(capturedProvider!.auth.oauth).toBeDefined();
    expect(capturedProvider!.auth.oauth!.name).toBe('Berget AI');
    expect(capturedProvider!.auth.oauth!.isSubscription).toBe(true);
    expect(typeof capturedProvider!.auth.oauth!.login).toBe('function');
    expect(typeof capturedProvider!.auth.oauth!.refresh).toBe('function');
    expect(typeof capturedProvider!.auth.oauth!.toAuth).toBe('function');
    // fetchModels is the ModelsStore-persisted refresh path.
    expect(typeof capturedProvider!.refreshModels).toBe('function');
  });

  test('oauth.toAuth returns the access token as the request apiKey', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    globalThis.fetch = (): Promise<Response> => {
      return Promise.resolve(
        Response.json(
          { models: [] },
          {
            headers: { 'Content-Type': 'application/json' },
            status: 200,
          },
        ),
      );
    };

    let capturedProvider: null | Provider = null;

    const mockPi = {
      registerProvider: (provider: Provider): void => {
        capturedProvider = provider;
      },
    };

    const { default: extension } = await import('../index');
    await extension(mockPi as ExtensionAPI);

    // toAuth replaces the legacy getApiKey: the stored access token becomes
    // the request apiKey. It is async (covers lazy OAuth wrappers).
    const cred = {
      access: 'my-access-token',
      expires: Date.now() + 60_000,
      refresh: 'r',
      type: 'oauth' as const,
    };
    const auth = await capturedProvider!.auth.oauth!.toAuth(cred);
    expect(auth.apiKey).toBe('my-access-token');
  });

  test('oauth.refresh refreshes the credentials it receives', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    let capturedBody: null | string = null;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = resolveInputUrl(input);
      if (url.includes('/v1/models/chat')) {
        return Promise.resolve(
          Response.json({ models: [] }, { headers: { 'Content-Type': 'application/json' } }),
        );
      }
      if (url.includes('/v1/auth/refresh')) {
        capturedBody = typeof init?.body === 'string' ? init.body : '';
        return Promise.resolve(
          Response.json(
            { expires_in: 300, refresh_token: 'new-refresh-token', token: 'new-access-token' },
            { headers: { 'Content-Type': 'application/json' }, status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('Not found', { status: 404 }));
    };

    let capturedProvider: null | Provider = null;
    const mockPi = {
      registerProvider: (provider: Provider): void => {
        capturedProvider = provider;
      },
    };

    const { default: extension } = await import('../index');
    await extension(mockPi as ExtensionAPI);

    // oauth.refresh replaces the legacy refreshToken (same refresh_token
    // request, now (credential, signal?) -> OAuthCredential; signal is
    // required in pi-ai >= 0.85).
    const refreshed = await capturedProvider!.auth.oauth!.refresh(
      {
        access: 'old-access-token',
        expires: Date.now() - 1000,
        refresh: 'old-refresh-token',
        type: 'oauth',
      },
      new AbortController().signal,
    );

    expect(capturedBody).toContain('old-refresh-token');
    expect(refreshed.access).toBe('new-access-token');
    expect(refreshed.refresh).toBe('new-refresh-token');
  });

  test('extension falls back to snapshot models when model fetch returns an error', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    globalThis.fetch = (): Promise<Response> => {
      return Promise.resolve(new Response('Internal Server Error', { status: 500 }));
    };

    let capturedProvider: null | Provider = null;
    const mockPi = {
      registerProvider: (provider: Provider): void => {
        capturedProvider = provider;
      },
    };

    const { default: extension } = await import('../index');
    await extension(mockPi as ExtensionAPI);

    expect(capturedProvider).not.toBeNull();
    const ids = capturedProvider!.getModels().map((model) => model.id);
    expect(ids).toContain('google/gemma-4-31B-it');
    expect(ids).toContain('moonshotai/Kimi-K3.1-Pro');
    expect(ids).toContain('deepseek-ai/DeepSeek-V4.1-Flash-1214');
  });

  test('extension falls back to snapshot models when model fetch rejects', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    globalThis.fetch = (): Promise<Response> => Promise.reject(new Error('network down'));

    let capturedProvider: null | Provider = null;
    const mockPi = {
      registerProvider: (provider: Provider): void => {
        capturedProvider = provider;
      },
    };

    const { default: extension } = await import('../index');
    await extension(mockPi as ExtensionAPI);

    expect(capturedProvider).not.toBeNull();
    expect(capturedProvider!.getModels().length).toBeGreaterThan(0);
  });

  test('extension bounds startup discovery and registers fallback models on timeout', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    const timeoutController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal);

    try {
      let markFetchCalled!: () => void;
      const fetchCalled = new Promise<void>((resolve) => {
        markFetchCalled = resolve;
      });

      globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const signal = init?.signal;
        if (signal?.aborted) {
          return Promise.reject(new Error('The operation was aborted'));
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new Error('The operation was aborted'));
          });
          markFetchCalled();
        });
      };

      let capturedProvider: null | Provider = null;
      const mockPi = {
        registerProvider: (provider: Provider): void => {
          capturedProvider = provider;
        },
      };

      const { default: extension } = await import('../index');
      const pending = extension(mockPi as ExtensionAPI);
      await fetchCalled;
      timeoutController.abort();
      await pending;

      expect(capturedProvider).not.toBeNull();
      expect(capturedProvider!.getModels().length).toBeGreaterThan(0);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  test('all models have compat.supportsDeveloperRole = false', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    globalThis.fetch = (): Promise<Response> => {
      return Promise.resolve(
        Response.json(
          {
            models: [
              {
                contextWindow: 32_000,
                id: 'model-a',
                inputPricePerToken: 0,
                outputPricePerToken: 0,
              },
              {
                contextWindow: 128_000,
                id: 'model-b',
                inputPricePerToken: 0.000_001,
                outputPricePerToken: 0.000_003,
              },
            ],
          },
          { headers: { 'Content-Type': 'application/json' }, status: 200 },
        ),
      );
    };

    let capturedProvider: null | Provider = null;
    const mockPi = {
      registerProvider: (provider: Provider): void => {
        capturedProvider = provider;
      },
    };

    const { default: extension } = await import('../index');
    await extension(mockPi as ExtensionAPI);

    for (const model of capturedProvider!.getModels()) {
      expect(model.compat).toEqual({ supportsDeveloperRole: false });
    }
  });

  test('refreshModels is registered and re-runs live discovery into the store', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    let modelsCallCount = 0;
    globalThis.fetch = (input: RequestInfo | URL): Promise<Response> => {
      const url = resolveInputUrl(input);
      if (url.includes('/v1/models/chat')) {
        modelsCallCount += 1;
        // The factory's fetch returns gpt-oss-120b; refreshModels's fetch
        // returns a different list (model swapped) to prove the refresh path
        // re-runs fetchBergetModels rather than replaying the startup list.
        const id =
          modelsCallCount === 1 ? 'openai/gpt-oss-120b' : 'meta-llama/Llama-3.3-70B-Instruct';
        return Promise.resolve(
          Response.json(
            {
              models: [
                {
                  contextWindow: 128_000,
                  id,
                  inputPricePerToken: 0.000_001,
                  outputPricePerToken: 0.000_002,
                },
              ],
            },
            { headers: { 'Content-Type': 'application/json' }, status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('Not found', { status: 404 }));
    };

    let capturedProvider: null | Provider = null;
    const mockPi = {
      registerProvider: (provider: Provider): void => {
        capturedProvider = provider;
      },
    };

    const { default: extension } = await import('../index');
    await extension(mockPi as ExtensionAPI);

    // Startup: one fetch, the baseline list published by createProvider is
    // gpt-oss-120b — the live catalog replaces the fallback snapshot wholesale.
    expect(modelsCallCount).toBe(1);
    expect(typeof capturedProvider!.refreshModels).toBe('function');
    expect(capturedProvider!.getModels().map((model) => model.id)).toEqual(['openai/gpt-oss-120b']);

    // refreshModels: createProvider's fetchModels-backed refresh re-runs
    // fetchBergetModels (second fetch), then persists the result. The context
    // shape differs between pi-ai versions: 0.83 takes a `store`, 0.85 takes
    // a `publish()` callback (and always a `signal`). The mock below supports
    // both — publish applies `update()` and forwards `persist` to the store —
    // so the test runs green against either version.
    let storeWroteModels: unknown = null;
    await capturedProvider!.refreshModels!({
      allowNetwork: true,
      signal: new AbortController().signal,
      // 0.85 contract; unused by 0.83.
      publish: (publication: { update?: () => void; persist?: unknown }) => {
        publication.update?.();
        if (publication.persist) {
          storeWroteModels = publication.persist;
        }
        return Promise.resolve(true);
      },
      // 0.83 contract; unused by 0.85.
      store: {
        read: () => Promise.resolve() as Promise<ModelsStoreEntry | undefined>,
        write: (entry: ModelsStoreEntry) => {
          storeWroteModels = entry;
          return Promise.resolve();
        },
        delete: () => Promise.resolve(),
      },
    } as Parameters<NonNullable<typeof capturedProvider>['refreshModels']>[0]);
    expect(modelsCallCount).toBe(2);
    // createProvider persists the fetched Model[] through the store.
    expect(storeWroteModels).not.toBeNull();
    const written = storeWroteModels as { models: { id: string }[]; checkedAt: number };
    expect(written.models).toHaveLength(1);
    expect(written.models[0].id).toBe('meta-llama/Llama-3.3-70B-Instruct');
    expect(typeof written.checkedAt).toBe('number');
    // The merged catalog (baseline over-written by id, new dynamic ids
    // appended) now contains the refreshed model — it appears alongside the
    // baseline gpt-oss-120b because the ids differ (see Risks #1: a model
    // removed upstream lingers in the baseline until the next createProvider).
    const mergedIds = capturedProvider!.getModels().map((m) => m.id);
    expect(mergedIds).toContain('meta-llama/Llama-3.3-70B-Instruct');
    expect(mergedIds).toContain('openai/gpt-oss-120b');
  });
});
