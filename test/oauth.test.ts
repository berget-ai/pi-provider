import type {
  AuthEvent,
  AuthInteraction,
  AuthPrompt,
  OAuthCredential,
} from '@earendil-works/pi-ai';
import * as http from 'node:http';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  generatePKCE,
  loginBerget,
  refreshBergetToken,
  resolveInputUrl,
  startCallbackServer,
} from '../index';

/** Raw request against the loopback callback server, bypassing fetch mocks. */
function callbackRequest(path: string): Promise<{ body: string; status: number }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', path, port: 8787 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
      });
      response.on('end', () => {
        resolve({ body, status: response.statusCode ?? 0 });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

/** The <p> text of the browser-facing response page. */
function pageMessage(body: string): string {
  return /<p>([^<]*)<\/p>/.exec(body)?.[1] ?? '';
}

async function hitCallback(authUrl: string): Promise<void> {
  const urlObject = new URL(authUrl);
  const state = urlObject.searchParams.get('state')!;
  const resp = await fetch(`http://localhost:8787/callback?code=test-auth-code&state=${state}`);
  await resp.text();
}

function mockFetch(
  originalFetch: typeof globalThis.fetch,
  overrides?: {
    onToken?: (body: string) => Response;
  },
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = resolveInputUrl(input);
    if (url.includes('localhost:8787/callback')) {
      return originalFetch(input, init);
    }
    if (url.includes('/openid-connect/token')) {
      const body = init?.body;
      const bodyString = body instanceof URLSearchParams ? body.toString() : '';
      if (overrides?.onToken) return overrides.onToken(bodyString);
      return Response.json(
        {
          access_token: 'test-access-token',
          expires_in: 300,
          refresh_token: 'test-refresh-token',
        },
        { headers: { 'Content-Type': 'application/json' }, status: 200 },
      );
    }
    return new Response('Not found', { status: 404 });
  };
}

/**
 * Build an `AuthInteraction` mock whose individual events/prompts are spies.
 * Defaults model the legacy `OAuthLoginCallbacks` baseline: the `manual_code`
 * prompt never resolves (so the callback server or the `text` fallback wins),
 * and `notify` (auth-url/progress) records its event for assertions.
 */
function mockInteraction(
  overrides: {
    onNotify?: (event: AuthEvent) => void;
    manualCode?: (prompt: AuthPrompt) => Promise<string>;
    text?: (prompt: AuthPrompt) => Promise<string>;
  } = {},
): AuthInteraction & { notify: ReturnType<typeof vi.fn>; prompt: ReturnType<typeof vi.fn> } {
  const notify = vi.fn((event: AuthEvent) => {
    overrides.onNotify?.(event);
  });
  const prompt = vi.fn((p: AuthPrompt): Promise<string> => {
    if (p.type === 'manual_code') {
      return (overrides.manualCode ?? (() => new Promise(() => {})))(p);
    }
    // 'text' fallback (the only other prompt type the login flow issues).
    return (overrides.text ?? (() => Promise.resolve('fallback-code')))(p);
  });
  return { notify, prompt };
}

describe('OAuth & Token Refresh', () => {
  let originalFetch: typeof globalThis.fetch;
  let originalEnvironment: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalEnvironment = { ...process.env };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnvironment;
    vi.restoreAllMocks();
  });

  test('generatePKCE() creates a spec-compliant code verifier', async () => {
    const { challenge, verifier } = await generatePKCE();

    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(verifier).toMatch(/^[\w-]+$/);
    expect(challenge.length).toBeGreaterThanOrEqual(43);
    expect(challenge.length).toBeLessThanOrEqual(128);
    expect(challenge).toMatch(/^[\w-]+$/);
  });

  test('login() starts callback server and generates correct PKCE auth URL', async () => {
    process.env.BERGET_AUTH_URL = 'https://test-login.berget.ai';
    process.env.BERGET_OAUTH_TIMEOUT_MS = '1000';

    let resolveAuthUrl: (url: string) => void;
    const authUrlPromise = new Promise<string>((resolve) => {
      resolveAuthUrl = resolve;
    });

    const interaction = mockInteraction({
      onNotify: (event) => {
        if (event.type === 'auth_url') resolveAuthUrl(event.url);
      },
    });

    globalThis.fetch = mockFetch(originalFetch);

    const loginPromise = loginBerget(interaction);
    loginPromise.catch(() => {});

    const authUrl = await authUrlPromise;
    await hitCallback(authUrl);
    await loginPromise;

    expect(authUrl).toContain(
      'https://test-login.berget.ai/realms/berget/protocol/openid-connect/auth',
    );
    expect(authUrl).toContain('client_id=berget-code');
    expect(authUrl).toContain('response_type=code');
    expect(authUrl).toContain('redirect_uri=http%3A%2F%2F127.0.0.1%3A8787%2Fcallback');
    expect(authUrl).toContain('scope=openid');
    expect(authUrl).toContain('code_challenge_method=S256');
  });

  test('login() exchanges code from callback for tokens with 1-min buffer', async () => {
    process.env.BERGET_AUTH_URL = 'https://test-login.berget.ai';
    process.env.BERGET_OAUTH_TIMEOUT_MS = '1000';

    let capturedTokenBody: null | string = null;

    let resolveAuthUrl: (url: string) => void;
    const authUrlPromise = new Promise<string>((resolve) => {
      resolveAuthUrl = resolve;
    });

    const interaction = mockInteraction({
      onNotify: (event) => {
        if (event.type === 'auth_url') resolveAuthUrl(event.url);
      },
    });

    globalThis.fetch = mockFetch(originalFetch, {
      onToken: (body) => {
        capturedTokenBody = body;
        return Response.json(
          {
            access_token: 'test-access-token',
            expires_in: 300,
            refresh_token: 'test-refresh-token',
          },
          { headers: { 'Content-Type': 'application/json' }, status: 200 },
        );
      },
    });

    const beforeLogin = Date.now();
    const loginPromise = loginBerget(interaction);
    loginPromise.catch(() => {});

    const authUrl = await authUrlPromise;
    await hitCallback(authUrl);
    const creds = await loginPromise;
    const afterLogin = Date.now();

    expect(creds.access).toBe('test-access-token');
    expect(creds.refresh).toBe('test-refresh-token');
    expect(creds.expires).toBeGreaterThanOrEqual(beforeLogin + 300 * 1000 - 60 * 1000);
    expect(creds.expires).toBeLessThanOrEqual(afterLogin + 300 * 1000 - 60 * 1000);

    expect(capturedTokenBody).toContain('grant_type=authorization_code');
    expect(capturedTokenBody).toContain('client_id=berget-code');
    expect(capturedTokenBody).toContain('code=test-auth-code');
    expect(capturedTokenBody).toContain('code_verifier=');
  });

  test('login() falls back to text prompt when callback server times out', async () => {
    process.env.BERGET_AUTH_URL = 'https://test-login.berget.ai';
    process.env.BERGET_OAUTH_TIMEOUT_MS = '200';

    const interaction = mockInteraction({
      // The timeout fallback: resolve the `text` prompt with a fallback code.
      text: () => Promise.resolve('fallback-code'),
    });

    globalThis.fetch = mockFetch(originalFetch);

    const creds = await loginBerget(interaction);

    // The `text` fallback prompt was issued (not the `manual_code` race,
    // which times out first), and the fallback code exchanged successfully.
    const calls = interaction.prompt.mock.calls as [AuthPrompt][];
    const textCall = calls.find((c) => c[0].type === 'text');
    expect(textCall).toBeDefined();
    expect(creds.access).toBe('test-access-token');
  });

  test('login() throws on token exchange failure', async () => {
    process.env.BERGET_AUTH_URL = 'https://test-login.berget.ai';
    process.env.BERGET_OAUTH_TIMEOUT_MS = '1000';

    let resolveAuthUrl: (url: string) => void;
    const authUrlPromise = new Promise<string>((resolve) => {
      resolveAuthUrl = resolve;
    });

    const interaction = mockInteraction({
      onNotify: (event) => {
        if (event.type === 'auth_url') resolveAuthUrl(event.url);
      },
    });

    globalThis.fetch = mockFetch(originalFetch, {
      onToken: () => new Response('Unauthorized', { status: 401 }),
    });

    const loginPromise = loginBerget(interaction);
    loginPromise.catch(() => {});

    const authUrl = await authUrlPromise;
    await hitCallback(authUrl);

    await expect(loginPromise).rejects.toThrow('Token exchange failed');
  });

  test('login() uses manual_code prompt when callback never hits', async () => {
    process.env.BERGET_AUTH_URL = 'https://test-login.berget.ai';
    process.env.BERGET_OAUTH_TIMEOUT_MS = '1000';

    let manualCodePrompted = false;

    const interaction = mockInteraction({
      manualCode: () => {
        manualCodePrompted = true;
        return Promise.resolve(
          'http://localhost:8787/callback?code=manual-code&state=will-be-ignored',
        );
      },
    });

    globalThis.fetch = mockFetch(originalFetch);

    const creds = await loginBerget(interaction);

    expect(manualCodePrompted).toBe(true);
    expect(creds.access).toBe('test-access-token');
  });

  test('login() calls notify with progress during token exchange', async () => {
    process.env.BERGET_AUTH_URL = 'https://test-login.berget.ai';
    process.env.BERGET_OAUTH_TIMEOUT_MS = '1000';

    let resolveAuthUrl: (url: string) => void;
    const authUrlPromise = new Promise<string>((resolve) => {
      resolveAuthUrl = resolve;
    });
    let progressMessage = '';

    const interaction = mockInteraction({
      onNotify: (event) => {
        if (event.type === 'auth_url') resolveAuthUrl(event.url);
        else if (event.type === 'progress') progressMessage = event.message;
      },
    });

    globalThis.fetch = mockFetch(originalFetch);

    const loginPromise = loginBerget(interaction);
    loginPromise.catch(() => {});

    const authUrl = await authUrlPromise;
    await hitCallback(authUrl);
    await loginPromise;

    expect(progressMessage).toContain('Exchanging');
  });

  test('refreshToken() calls Berget API refresh endpoint', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    let capturedBody: null | string = null;

    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = resolveInputUrl(input);
      if (url.includes('/v1/auth/refresh')) {
        const body = init?.body;
        capturedBody = typeof body === 'string' ? body : JSON.stringify(body);
        return Promise.resolve(
          Response.json(
            {
              expires_in: 300,
              refresh_token: 'new-refresh-token',
              token: 'new-access-token',
            },
            { headers: { 'Content-Type': 'application/json' }, status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('Not found', { status: 404 }));
    };

    const inputCreds: OAuthCredential = {
      access: 'old-access-token',
      expires: Date.now() - 1000,
      refresh: 'old-refresh-token',
      type: 'oauth',
    };

    const beforeRefresh = Date.now();
    const newCreds = await refreshBergetToken(inputCreds);
    const afterRefresh = Date.now();

    expect(capturedBody).toContain('refresh_token');
    expect(capturedBody).toContain('old-refresh-token');
    expect(newCreds.access).toBe('new-access-token');
    expect(newCreds.refresh).toBe('new-refresh-token');
    expect(newCreds.expires).toBeGreaterThanOrEqual(beforeRefresh + 300 * 1000 - 60 * 1000);
    expect(newCreds.expires).toBeLessThanOrEqual(afterRefresh + 300 * 1000 - 60 * 1000);
  });

  test('refreshToken() throws on 401 failure', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    globalThis.fetch = (): Promise<Response> =>
      Promise.resolve(new Response('Unauthorized', { status: 401 }));

    const inputCreds: OAuthCredential = {
      access: 'old-access-token',
      expires: Date.now() - 1000,
      refresh: 'expired-refresh-token',
      type: 'oauth',
    };

    await expect(refreshBergetToken(inputCreds)).rejects.toThrow('Token refresh failed: 401');
  });

  test('refreshToken() throws on network error', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    globalThis.fetch = (): Promise<Response> => {
      throw new Error('Network error');
    };

    const inputCreds: OAuthCredential = {
      access: 'some-access-token',
      expires: Date.now() - 1000,
      refresh: 'some-refresh-token',
      type: 'oauth',
    };

    await expect(refreshBergetToken(inputCreds)).rejects.toThrow('Network error');
  });

  test('refreshToken() sequential refresh chain works when refresh_token is rotated', async () => {
    process.env.BERGET_API_URL = 'https://test-api.berget.ai';

    let callCount = 0;
    globalThis.fetch = (): Promise<Response> => {
      callCount++;
      return Promise.resolve(
        Response.json(
          {
            expires_in: 300,
            refresh_token: `refresh-token-${String(callCount)}`,
            token: `access-token-${String(callCount)}`,
          },
          { headers: { 'Content-Type': 'application/json' }, status: 200 },
        ),
      );
    };

    const creds: OAuthCredential = {
      access: 'initial-access-token',
      expires: Date.now() - 1000,
      refresh: 'initial-refresh-token',
      type: 'oauth',
    };

    const firstRefresh = await refreshBergetToken(creds);
    expect(firstRefresh.access).toBe('access-token-1');
    expect(firstRefresh.refresh).toBe('refresh-token-1');

    const secondRefresh = await refreshBergetToken(firstRefresh);
    expect(secondRefresh.access).toBe('access-token-2');
    expect(secondRefresh.refresh).toBe('refresh-token-2');
  });

  test('refreshToken() with non-JSON response body throws', async () => {
    process.env.BERGET_AUTH_URL = 'https://test-auth.berget.ai';

    globalThis.fetch = (): Promise<Response> =>
      Promise.resolve(
        new Response('<html>Internal Server Error</html>', {
          headers: { 'Content-Type': 'text/html' },
          status: 200,
        }),
      );

    const inputCreds: OAuthCredential = {
      access: 'old-access-token',
      expires: Date.now() - 1000,
      refresh: 'old-refresh-token',
      type: 'oauth',
    };

    await expect(refreshBergetToken(inputCreds)).rejects.toThrow();
  });
});

describe('OAuth callback server HTTP branches', () => {
  // Real loopback requests against the callback server: the login-flow tests
  // above only cover the happy path, so these pin the 404/400 branches.
  let server: Awaited<ReturnType<typeof startCallbackServer>> | null = null;

  afterEach(() => {
    server?.close();
    server = null;
  });

  test('a non-callback path returns 404 and leaves the wait pending', async () => {
    server = await startCallbackServer('expected-state');

    const notFound = await callbackRequest('/favicon.ico');
    expect(notFound.status).toBe(404);
    expect(pageMessage(notFound.body)).toBe('Not found.');

    const ok = await callbackRequest('/callback?code=the-code&state=expected-state');
    expect(ok.status).toBe(200);
    expect(await server.waitForCode()).toEqual({ code: 'the-code' });
  });

  test('an error param renders an escaped failure page and settles the wait with null', async () => {
    server = await startCallbackServer('expected-state');

    const response = await callbackRequest('/callback?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E');

    expect(response.status).toBe(400);
    expect(pageMessage(response.body)).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(response.body).not.toContain('<script>');
    expect(await server.waitForCode()).toBeNull();
  });

  test.each([
    ['/callback', 'Missing authorization code.'],
    ['/callback?code=only-code', 'Missing authorization code.'],
    ['/callback?code=&state=expected-state', 'Missing authorization code.'],
    ['/callback?code=the-code&state=wrong-state', 'State mismatch. Please try again.'],
  ])('%s returns 400 with %s', async (path, message) => {
    server = await startCallbackServer('expected-state');

    const response = await callbackRequest(path);

    expect(response.status).toBe(400);
    expect(pageMessage(response.body)).toBe(message);
    expect(await server.waitForCode()).toBeNull();
  });

  // Characterisation: once a failure branch has settled the wait, a later valid
  // callback is still answered with the success page even though nobody reads
  // the code any more.
  test('a valid callback after the wait settled renders the success page', async () => {
    server = await startCallbackServer('expected-state');
    await callbackRequest('/callback?code=the-code&state=wrong-state');
    expect(await server.waitForCode()).toBeNull();

    const late = await callbackRequest('/callback?code=late-code&state=expected-state');

    expect(late.status).toBe(200);
    expect(pageMessage(late.body)).toBe('You can close this window and return to Pi.');
  });
});
