/**
 * Pi extension exposing Berget AI models as a custom provider.
 *
 * Exports an async factory function (the default export) that Pi awaits during
 * startup, so model discovery and provider registration complete before the
 * first prompt or model listing. The named exports implement the OAuth
 * Authorization Code + PKCE login/refresh flow and the model mapping used by
 * the entry point and the test suite.
 *
 * @packageDocumentation
 */
import {
  createProvider,
  envApiKeyAuth,
  type AuthInteraction,
  type ClassifierFunction,
  type ClassifierModel,
  type Model,
  type OAuthAuth,
  type OAuthCredential,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Socket } from 'node:net';

import * as http from 'node:http';

import QRCode from 'qrcode';

// === Constants ===

const DEFAULT_MAX_TOKENS = 32_768;
const STARTUP_FETCH_TIMEOUT_MS = 5000;
const ACCESS_TOKEN_EXPIRY_BUFFER_MS = 60 * 1000;
const KEYCLOAK_CLIENT_ID = 'berget-code';
const CALLBACK_PORT = 8787;
const CALLBACK_HOST = '127.0.0.1';
const CALLBACK_PATH = '/callback';
const REDIRECT_URI = `http://127.0.0.1:${String(CALLBACK_PORT)}${CALLBACK_PATH}`;

// Read fresh at every call so env overrides take effect without a restart.
function getOAuthTimeoutMs(): number {
  const configured = Number.parseInt(process.env.BERGET_OAUTH_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(configured) && configured > 0 ? configured : 5 * 60 * 1000;
}

// === Model Capability Overrides ===
// Manual overrides for model capabilities not returned by /v1/models/chat.
// Hugging Face model cards are the source of truth for these values.

/**
 * Manual capability overrides for models whose `/v1/models/chat` entry is
 * wrong or incomplete. Keys are model ids; Hugging Face model cards are the
 * source of truth for reasoning, input modalities, and `maxTokens`.
 *
 * Override fragments target the `Model<'openai-completions'>` shape (api,
 * provider, and baseUrl are filled in by mapBergetModelToModel). Only the
 * capability fields a given model actually needs to override are set.
 */
export const MODEL_OVERRIDES: Record<string, Partial<Model<'openai-completions'>>> = {
  'google/gemma-4-31B-it': {
    input: ['text', 'image'],
    reasoning: true,
    // Gemma 4 reasoning is a binary enable_thinking flag, so only off/high
    // are meaningful. Holes collapse to the nearest supported level.
    thinkingLevelMap: {
      high: 'high',
      low: null,
      max: null,
      medium: null,
      minimal: null,
      off: 'none',
      xhigh: null,
    },
  },
  'mistralai/Mistral-Small-3.2-24B-Instruct-2506': {
    input: ['text', 'image'],
    reasoning: false,
  },
  'moonshotai/Kimi-K3': {
    input: ['text', 'image'],
    reasoning: true,
    // Kimi K3 keeps K2's binary thinking.type (enabled/disabled) — only off/high.
    thinkingLevelMap: {
      high: 'high',
      low: null,
      max: null,
      medium: null,
      minimal: null,
      off: 'none',
      xhigh: null,
    },
  },
  'moonshotai/Kimi-K3.1-Pro': {
    input: ['text', 'image'],
    reasoning: true,
    // Kimi K3.1 Pro supports reasoning_effort low/high/max (default max);
    // no off level is documented. Holes collapse to the nearest supported level.
    thinkingLevelMap: {
      high: 'high',
      low: 'low',
      max: 'max',
      medium: null,
      minimal: null,
      off: null,
      xhigh: null,
    },
  },
  'Qwen/Qwen3.8-27B-FP8': {
    input: ['text', 'image'],
    reasoning: true,
    // Qwen3.8 supports reasoning_effort (xhigh by default, medium, low);
    // off is reached via enable_thinking=false. Holes collapse to nearest.
    thinkingLevelMap: {
      high: null,
      low: 'low',
      max: null,
      medium: 'medium',
      minimal: null,
      off: 'none',
      xhigh: 'xhigh',
    },
  },
  'zai-org/GLM-5.3-Flash': {
    input: ['text', 'image'],
    reasoning: true,
    // Thinking is always on (the chat template opens <think> unconditionally —
    // there is no enable_thinking switch); reasoning_effort accepts only
    // low/high/max and any other value silently falls back to max, so
    // unsupported levels are blocked (null) rather than passed through.
    thinkingLevelMap: {
      high: 'high',
      low: 'low',
      max: 'max',
      medium: null, // clamps up to high
      minimal: null, // clamps up to low
      off: null, // thinking cannot be disabled — level hidden from selector
      xhigh: null, // clamps up to max
    },
  },
};

// === Types ===

interface BergetModel {
  contextWindow: number;
  id: string;
  inputPricePerToken: number;
  outputPricePerToken: number;
}

// Snapshot of the public chat catalog used when startup discovery fails or
// times out, so an offline machine or API outage does not prevent the provider
// from registering. Successful discovery replaces this list wholesale.
const FALLBACK_CHAT_MODELS: BergetModel[] = [
  {
    contextWindow: 32_768,
    id: 'mistralai/Mistral-Small-3.2-24B-Instruct-2506',
    inputPricePerToken: 0.000_000_3,
    outputPricePerToken: 0.000_000_3,
  },
  {
    contextWindow: 1_048_576,
    id: 'zai-org/GLM-5.3-Flash',
    inputPricePerToken: 0.000_000_25,
    outputPricePerToken: 0.000_000_5,
  },
  {
    contextWindow: 327_680,
    id: 'moonshotai/Kimi-K3.1-Pro',
    inputPricePerToken: 0.000_003,
    outputPricePerToken: 0.000_01,
  },
  {
    contextWindow: 262_144,
    id: 'google/gemma-4-31B-it',
    inputPricePerToken: 0.000_000_25,
    outputPricePerToken: 0.000_000_5,
  },
];

interface CallbackResult {
  code: string;
}

function fallbackBergetModels(): Model<'openai-completions'>[] {
  return FALLBACK_CHAT_MODELS.map((model) => mapBergetModelToModel(model));
}

// === Model Fetching & Mapping ===

/**
 * Fetch the Berget chat model list and map each entry to a pi-ai
 * `Model<'openai-completions'>` for provider registration.
 *
 * @remarks - `GET /v1/models/chat` against {@link getApiUrl}. Numeric fields are
 *          coerced to 0 rather than failing — they're informational, and a bad
 *          value must not block model selection. Entries with no valid id are
 *          dropped, since there's no model to select without one.
 * @param signal - Optional abort signal forwarded to the catalog request.
 * @throws `Failed to fetch models: <status> <statusText>` on non-2xx,
 *         `Malformed model list response: ...` when the body isn't an object
 *         with a `models` array.
 */
export async function fetchBergetModels(
  signal?: AbortSignal,
): Promise<Model<'openai-completions'>[]> {
  const apiUrl = getApiUrl();
  const response = await fetch(`${apiUrl}/v1/models/chat`, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch models: ${String(response.status)} ${response.statusText}`);
  }
  const data: unknown = await response.json();
  if (
    !data ||
    typeof data !== 'object' ||
    !Array.isArray((data as Record<string, unknown>).models)
  ) {
    throw new Error('Malformed model list response: expected { models: [...] }');
  }
  const raw = (data as Record<string, unknown>).models as unknown[];
  return raw
    .map((entry) => coerceBergetModel(entry))
    .filter((model): model is BergetModel => model !== null)
    .map((model) => mapBergetModelToModel(model));
}

/**
 * Map a {@link BergetModel} to a pi-ai `Model<'openai-completions'>`.
 *
 * @remarks Pricing is per-token in the API but per-million-token in Pi, so
 *          `input`/`output` are scaled by `1e6`. Defaults to `text`-only input,
 *          `reasoning: false`, and `DEFAULT_MAX_TOKENS`. The provider identity
 *          (`api`, `provider`, `baseUrl`) is fixed for every Berget model.
 *          Per-id {@link MODEL_OVERRIDES} are spread last and win on conflict.
 */
export function mapBergetModelToModel(model: BergetModel): Model<'openai-completions'> {
  const base: Model<'openai-completions'> = {
    api: 'openai-completions',
    baseUrl: getInferenceUrl(),
    compat: {
      supportsDeveloperRole: false,
    },
    contextWindow: model.contextWindow,
    cost: {
      cacheRead: 0,
      cacheWrite: 0,
      input: model.inputPricePerToken * 1e6,
      output: model.outputPricePerToken * 1e6,
    },
    id: model.id,
    input: ['text'],
    maxTokens: DEFAULT_MAX_TOKENS,
    name: model.id,
    provider: 'berget',
    reasoning: false,
  };

  return { ...base, ...MODEL_OVERRIDES[model.id] };
}

// Returns a usable BergetModel, or null when the entry has no valid id (a model
// can't be selected without one). Numeric fields coerce to 0 rather than
// dropping the model: the SDK treats contextWindow <= 0 as "unknown".
function coerceBergetModel(entry: unknown): BergetModel | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id : '';
  if (!id) return null;
  return {
    contextWindow: typeof record.contextWindow === 'number' ? record.contextWindow : 0,
    id,
    inputPricePerToken:
      typeof record.inputPricePerToken === 'number' ? record.inputPricePerToken : 0,
    outputPricePerToken:
      typeof record.outputPricePerToken === 'number' ? record.outputPricePerToken : 0,
  };
}

// === Classifier Models ===

/** Context windows for known System One classifier models, keyed by catalog id. */
const SYSTEM_ONE_CONTEXT_WINDOWS: Record<string, number> = {
  // Cloudflare documents a 64K context for the Clef decision models
  // (blog.cloudflare.com/clef-decision-models).
  'Cloudflare/clef-flash': 65_536,
  'convaiinnovations/laya': 8192,
  'Qwen/Qwen3.5-2B': 262_144,
};

/**
 * Fallback context window for system-one models missing from
 * {@link SYSTEM_ONE_CONTEXT_WINDOWS}. Conservative on purpose: an understated
 * window only hides older turns, an overstated one sends requests that fail at
 * the inference API.
 */
const DEFAULT_SYSTEM_ONE_CONTEXT_WINDOW = 8192;

/** A validated `model_type: "system-one"` entry from the model catalog. */
interface SystemOneCatalogEntry {
  id: string;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
}

/**
 * Fetch the System One classifier models from the Berget model catalog and map
 * each entry to a pi-ai `ClassifierModel<'typesafe-system-one'>`.
 *
 * @remarks - `GET /v1/models` against {@link getApiUrl}; only entries with
 *          `model_type: "system-one"` are kept. No lifecycle filtering on the
 *          client: the catalog never lists retired or hidden models (the
 *          inference API's `isPublicModel` rule), and deprecated models are
 *          intentionally still served until their end-of-life date. Ids
 *          are catalog ids (e.g. `Qwen/Qwen3.5-2B`): the wire payload sends
 *          `id` as the request `model`, and the server resolves full catalog
 *          ids per request. Context windows are not part of the catalog
 *          response, so they come from {@link SYSTEM_ONE_CONTEXT_WINDOWS},
 *          falling back to {@link DEFAULT_SYSTEM_ONE_CONTEXT_WINDOW}. Catalog
 *          prices (€/M tokens) pass through unchanged — pi-ai cost fields are
 *          also per million tokens. Missing numeric fields coerce to 0 rather
 *          than dropping the model — a bad value must not block the user from
 *          having a classifier.
 * @param signal - Optional abort signal forwarded to the catalog request.
 * @throws `Failed to fetch classifiers: <status> <statusText>` on non-2xx,
 *         `Malformed model catalog response: ...` when the body isn't an
 *         OpenAI-style `{ object: 'list', data: [...] }`.
 */
export async function fetchBergetClassifiers(
  signal?: AbortSignal,
): Promise<ClassifierModel<'typesafe-system-one'>[]> {
  const apiUrl = getApiUrl();
  const response = await fetch(`${apiUrl}/v1/models`, { signal });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch classifiers: ${String(response.status)} ${response.statusText}`,
    );
  }
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !Array.isArray((data as Record<string, unknown>).data)) {
    throw new Error("Malformed model catalog response: expected { object: 'list', data: [...] }");
  }
  const raw = (data as Record<string, unknown>).data as unknown[];
  return raw
    .map((entry) => coerceSystemOneEntry(entry))
    .filter((entry): entry is SystemOneCatalogEntry => entry !== null)
    .map((entry) => mapSystemOneToClassifier(entry));
}

/** Returns a validated catalog entry, or null when the entry isn't usable. */
function coerceSystemOneEntry(entry: unknown): SystemOneCatalogEntry | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  if (record.model_type !== 'system-one') return null;
  const id = typeof record.id === 'string' ? record.id : '';
  if (!id) return null;
  const pricing =
    typeof record.pricing === 'object' && record.pricing !== null
      ? (record.pricing as Record<string, unknown>)
      : {};
  return {
    id,
    inputPricePerMillion: typeof pricing.input === 'number' ? pricing.input : 0,
    outputPricePerMillion: typeof pricing.output === 'number' ? pricing.output : 0,
  };
}

function mapSystemOneToClassifier(
  entry: SystemOneCatalogEntry,
): ClassifierModel<'typesafe-system-one'> {
  return {
    api: 'typesafe-system-one',
    baseUrl: getInferenceUrl(),
    contextWindow: SYSTEM_ONE_CONTEXT_WINDOWS[entry.id] ?? DEFAULT_SYSTEM_ONE_CONTEXT_WINDOW,
    cost: {
      cacheRead: 0,
      cacheWrite: 0,
      // pi-ai cost fields are per million tokens — same unit as the catalog.
      input: entry.inputPricePerMillion,
      output: entry.outputPricePerMillion,
    },
    id: entry.id,
    input: ['text'],
    // Display name is the catalog id (e.g. `Qwen/Qwen3.5-2B`) — unambiguous in
    // Pi's model list without inventing marketing names for upstream models.
    name: entry.id,
    provider: 'berget',
    type: 'classifier',
  };
}

/**
 * Resolve pi-ai's System One `classify` transport when the host pi exposes it
 * to extensions. Pi's extension loader only aliases a fixed set of pi-ai
 * entry points (root, `/compat`, `/oauth`, `/providers/all`) —
 * `api/typesafe-system-one` is not among them, so a static import would make
 * the whole extension fail to load. A caught dynamic import degrades
 * gracefully: `undefined` here means classifiers must not be registered.
 */
async function loadSystemOneClassify(): Promise<ClassifierFunction | undefined> {
  try {
    const { classify } = await import('@earendil-works/pi-ai/api/typesafe-system-one');
    return classify;
  } catch {
    return undefined;
  }
}

// === OAuth (Authorization Code + PKCE) ===

/**
 * Run the Berget OAuth 2.0 Authorization Code + PKCE login flow.
 *
 * Orchestrates: PKCE challenge/state → {@link buildAuthUrl} →
 * {@link collectAuthCode} → {@link exchangeToken}.
 *
 * @param callbacks - Pi OAuth callbacks (`onAuth`, `onPrompt`, optional
 *                   `onManualCodeInput`, `onProgress`).
 * @returns Access/refresh credentials with an expiry timestamp.
 * @throws `Missing authorization code` if no code is received.
 */
export async function loginBerget(interaction: AuthInteraction): Promise<OAuthCredential> {
  const method = await interaction.prompt({
    message: 'How do you want to sign in?',
    options: [
      {
        description: 'Opens the login page in a browser on this machine',
        id: 'browser',
        label: 'Login using this device',
      },
      {
        description: 'Scan a QR code with your phone — for SSH/headless machines',
        id: 'device',
        label: 'Login using other device with QR',
      },
    ],
    type: 'select',
  });

  if (method === 'device') {
    return loginBergetDeviceFlow(interaction);
  }

  const { challenge, verifier } = await generatePKCE();
  const state = generateRandomString();

  const authUrl = buildAuthUrl(challenge, state);

  const code = await collectAuthCode(interaction, authUrl, state);

  if (!code) {
    throw new Error('Missing authorization code');
  }

  interaction.notify({ message: 'Exchanging authorization code for tokens...', type: 'progress' });

  return exchangeToken(code, verifier, interaction.signal);
}

// === OAuth 2.0 Device Authorization Grant (RFC 8628) ===
//
// For headless environments (SSH, CI) where the loopback PKCE callback is not
// feasible. The user authenticates on another device; this machine polls the
// token endpoint until approval, denial, or expiry.

const DEVICE_AUTHORIZATION_ENDPOINT_PATH = '/protocol/openid-connect/auth/device';
const TOKEN_ENDPOINT_PATH = '/protocol/openid-connect/token';
const DEVICE_FLOW_SCOPE = 'openid email profile offline_access device-email-otp';

const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const MAX_POLL_INTERVAL_SECONDS = 30;
const QR_QUIET_ZONE_MODULES = 2;

interface DeviceAuthorizationResponse {
  device_code: string;
  expires_in: number;
  interval?: number;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
}

interface DeviceTokenErrorResponse {
  error?: string;
  error_description?: string;
}

/**
 * Run the Berget OAuth 2.0 Device Authorization Grant login flow.
 *
 * Requests a device/user code pair, surfaces it via the `device_code` auth
 * event (rendered natively by Pi), then polls the token endpoint until the
 * user approves, denies, or the code expires.
 *
 * @param interaction - Pi OAuth callbacks (`notify`, `signal`).
 * @returns Access/refresh credentials with an expiry timestamp.
 * @throws On denial, expiry, timeout, or authorization server errors.
 */
export async function loginBergetDeviceFlow(
  interaction: AuthInteraction,
): Promise<OAuthCredential> {
  const baseUrl = `${getAuthUrl()}/realms/berget`;

  throwIfLoginAborted(interaction.signal);
  const deviceInfo = await requestDeviceAuthorization(baseUrl, interaction.signal);
  throwIfLoginAborted(interaction.signal);

  const verificationUri = deviceInfo.verification_uri_complete ?? deviceInfo.verification_uri;

  interaction.notify({
    expiresInSeconds: deviceInfo.expires_in,
    intervalSeconds: deviceInfo.interval ?? DEFAULT_POLL_INTERVAL_SECONDS,
    type: 'device_code',
    userCode: deviceInfo.user_code,
    verificationUri,
  });

  interaction.notify({ message: 'Waiting for authorization...', type: 'progress' });

  // Pi's native device_code view renders only the link and the user code, so
  // append a scannable QR as an info event (appends without clearing).
  const qr = generateTerminalQrCode(verificationUri);
  interaction.notify({
    message: `Scan with your phone:\n\n${qr}`,
    type: 'info',
  });

  return pollForDeviceTokens(baseUrl, deviceInfo, interaction.signal);
}

async function requestDeviceAuthorization(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<DeviceAuthorizationResponse> {
  const response = await fetch(`${baseUrl}${DEVICE_AUTHORIZATION_ENDPOINT_PATH}`, {
    body: new URLSearchParams({
      client_id: KEYCLOAK_CLIENT_ID,
      scope: DEVICE_FLOW_SCOPE,
    }).toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    method: 'POST',
    signal,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to start device flow (${String(response.status)}): ${errorText}`);
  }

  return (await response.json()) as DeviceAuthorizationResponse;
}

/**
 * Map a token response body to a credential, or undefined when the body is
 * not a token response (i.e. an RFC 8628 error body to be handled by
 * {@link handleDevicePollError}). Exported for tests.
 */
export function extractDeviceTokenResult(
  data: Record<string, unknown>,
): OAuthCredential | undefined {
  if (
    typeof data.access_token !== 'string' ||
    typeof data.expires_in !== 'number' ||
    typeof data.refresh_token !== 'string'
  ) {
    return undefined;
  }
  return {
    access: data.access_token,
    expires: Date.now() + data.expires_in * 1000,
    refresh: data.refresh_token,
    type: 'oauth',
  };
}

/**
 * RFC 8628 token-poll error handling. Exported for tests.
 *
 * @returns `{ interval }` to adjust polling (slow_down), or throws a
 *          user-readable Error for terminal states. `authorization_pending`
 *          returns an empty object — keep polling unchanged.
 */
export function handleDevicePollError(
  errorData: DeviceTokenErrorResponse,
  intervalSeconds: number,
): { interval?: number } {
  switch (errorData.error) {
    case 'authorization_pending': {
      return {};
    }
    case 'slow_down': {
      return {
        interval: Math.min(
          intervalSeconds + DEFAULT_POLL_INTERVAL_SECONDS,
          MAX_POLL_INTERVAL_SECONDS,
        ),
      };
    }
    case 'access_denied': {
      throw new Error('Sign-in was denied on the other device.');
    }
    case 'expired_token': {
      throw new Error('The device code expired. Please try signing in again.');
    }
    default: {
      throw new Error(
        errorData.error_description
          ? `Device flow failed: ${errorData.error ?? 'unknown'} — ${errorData.error_description}`
          : `Device flow failed: ${errorData.error ?? 'unknown'}`,
      );
    }
  }
}

/**
 * Renders the QR matrix as half-block pairs: one character covers two
 * vertical modules using ▀/▄/█/space. Terminal cells are ~1:2 (w:h), so
 * one module = one char wide, half a char tall — i.e. square pixels.
 * Light blocks on the terminal's dark background — scannable on dark themes.
 * (Proven pattern from the opencode plugin; quadrant/sextant encodings were
 * tested there and rejected — stretched or unscannable.)
 */
function generateTerminalQrCode(data: string): string {
  // Error correction 'L' keeps the matrix one version smaller than 'M' for
  // our URL length — damage tolerance matters little on a clean screen.
  const code = QRCode.create(data, { errorCorrectionLevel: 'L' });
  const size = code.modules.size;
  const total = size + QR_QUIET_ZONE_MODULES * 2;

  const moduleAt = (row: number, col: number): number => {
    const qrRow = row - QR_QUIET_ZONE_MODULES;
    const qrCol = col - QR_QUIET_ZONE_MODULES;
    if (qrRow < 0 || qrRow >= size || qrCol < 0 || qrCol >= size) {
      return 0;
    }
    return code.modules.get(qrRow, qrCol) === 1 ? 1 : 0;
  };

  const rows: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let row = '';
    for (let c = 0; c < total; c += 1) {
      const top = moduleAt(r, c) === 1;
      const bottom = moduleAt(r + 1, c) === 1;
      if (top && bottom) {
        row += '█';
      } else if (top) {
        row += '▀';
      } else if (bottom) {
        row += '▄';
      } else {
        row += ' ';
      }
    }
    rows.push(row);
  }

  return rows.join('\n');
}

/**
 * Single token poll request. Returns undefined on transport errors or
 * non-JSON bodies (e.g. a 502 HTML page from the gateway in front of
 * Keycloak) so the caller keeps retrying until the deadline.
 */
async function fetchDeviceTokenPollBody(
  baseUrl: string,
  deviceInfo: DeviceAuthorizationResponse,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${TOKEN_ENDPOINT_PATH}`, {
      body: new URLSearchParams({
        client_id: KEYCLOAK_CLIENT_ID,
        device_code: deviceInfo.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }).toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
      signal,
    });
  } catch {
    throwIfLoginAborted(signal);
    return undefined;
  }

  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function pollForDeviceTokens(
  baseUrl: string,
  deviceInfo: DeviceAuthorizationResponse,
  signal?: AbortSignal,
): Promise<OAuthCredential> {
  const deadline = Date.now() + deviceInfo.expires_in * 1000;
  let intervalSeconds = deviceInfo.interval ?? DEFAULT_POLL_INTERVAL_SECONDS;

  while (Date.now() < deadline) {
    throwIfLoginAborted(signal);
    await deviceFlowSleep(intervalSeconds * 1000, signal);

    const data = await fetchDeviceTokenPollBody(baseUrl, deviceInfo, signal);
    throwIfLoginAborted(signal);
    if (!data) {
      continue;
    }

    const credential = extractDeviceTokenResult(data);
    if (credential) {
      return credential;
    }

    const action = handleDevicePollError(data, intervalSeconds);
    if (action.interval !== undefined) {
      intervalSeconds = action.interval;
    }
  }

  throw new Error('Authentication timed out. Please try signing in again.');
}

function deviceFlowSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Login cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Login cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Build the Keycloak authorization-code URL.
 *
 * @remarks Uses the `CALLBACK_HOST` loopback redirect and the
 *          `openid email profile offline_access` scope — `offline_access` is
 *          what yields the refresh token the refresh path depends on.
 */
export function buildAuthUrl(challenge: string, state: string): string {
  const authBaseUrl = getAuthUrl();
  const parameters = new URLSearchParams({
    client_id: KEYCLOAK_CLIENT_ID,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile offline_access',
    state,
  });
  return `${authBaseUrl}/realms/berget/protocol/openid-connect/auth?${parameters.toString()}`;
}

/**
 * Generate a PKCE code verifier and S256 code challenge.
 *
 * @remarks The verifier is 96 random bytes, base64url-encoded to a
 *          128-character string within RFC 7636's 43–128-character range.
 */
export async function generatePKCE(): Promise<{ challenge: string; verifier: string }> {
  const verifierBytes = new Uint8Array(96);
  crypto.getRandomValues(verifierBytes);
  const verifier = base64URLEncode(verifierBytes.buffer);
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const challenge = base64URLEncode(digest);
  return { challenge, verifier };
}

/**
 * Exchange an authorization code for OAuth tokens.
 *
 * @remarks Expiry is set with an `ACCESS_TOKEN_EXPIRY_BUFFER_MS` (60 s) lead
 *          buffer (`now + expires_in*1000 − 60s`) so a token expiring mid-request
 *          still triggers a refresh.
 * @throws `Token exchange failed: <status> <body>` on non-2xx.
 * @throws `Invalid token response: ...` when the body isn't a valid Keycloak token response.
 */
export async function exchangeToken(
  code: string,
  verifier: string,
  signal?: AbortSignal,
): Promise<OAuthCredential> {
  const authBaseUrl = getAuthUrl();
  const tokenResponse = await fetch(`${authBaseUrl}/realms/berget/protocol/openid-connect/token`, {
    body: new URLSearchParams({
      client_id: KEYCLOAK_CLIENT_ID,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT_URI,
    }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    method: 'POST',
    signal,
  });

  if (!tokenResponse.ok) {
    const errorBody = await tokenResponse.text();
    throw new Error(`Token exchange failed: ${String(tokenResponse.status)} ${errorBody}`);
  }

  const tokenData: unknown = await tokenResponse.json();
  if (!isKeycloakTokenResponse(tokenData)) {
    throw new Error(
      'Invalid token response: expected { access_token: string, expires_in: number, refresh_token: string }',
    );
  }

  return {
    access: tokenData.access_token,
    expires: Date.now() + tokenData.expires_in * 1000 - ACCESS_TOKEN_EXPIRY_BUFFER_MS,
    refresh: tokenData.refresh_token,
    type: 'oauth',
  };
}

/**
 * Collect an authorization code from the loopback callback server.
 *
 * Falls back to manual entry via `onPrompt` when no code arrives from the
 * callback (e.g. state mismatch, network error).
 *
 * @param serverFactory - Injectable server factory, defaulting to
 *        {@link startCallbackServer} so tests can pass a mock.
 * @returns The code, or `null` to trigger `onPrompt` fallback.
 */
export async function collectAuthCode(
  interaction: AuthInteraction,
  authUrl: string,
  state: string,
  serverFactory: typeof startCallbackServer = startCallbackServer,
): Promise<null | string> {
  const signal = interaction.signal;
  let callbackServer: Awaited<ReturnType<typeof startCallbackServer>> | null = null;

  try {
    throwIfLoginAborted(signal);
    callbackServer = await serverFactory(state);
    throwIfLoginAborted(signal);

    // Surface the auth URL. `notify` is fire-and-forget for UI events.
    interaction.notify({
      instructions:
        'Complete login in your browser. If the browser is on another machine, paste the full redirect URL here.',
      type: 'auth_url',
      url: authUrl,
    });

    // Race the loopback callback server against a `manual_code` prompt.
    // `resolveManualCode` runs the prompt concurrently with `waitForCode` and
    // times out via `getOAuthTimeoutMs()`, preserving the two-phase race that
    // `oauth-callback-errors.test.ts` encodes.
    let code: null | string = await resolveManualCode(callbackServer, interaction);

    throwIfLoginAborted(signal);
    if (!code) {
      const result = await callbackServer.waitForCode();
      throwIfLoginAborted(signal);
      code = result?.code ?? null;
    }

    if (code) return code;
  } finally {
    callbackServer?.close();
  }

  throwIfLoginAborted(signal);
  const abort = createAbortPromise(signal);
  try {
    return await Promise.race([
      interaction.prompt({
        message: 'Enter the authorization code from the callback URL',
        placeholder: 'Authorization code',
        type: 'text',
      }),
      abort.promise,
    ]);
  } finally {
    abort.dispose();
  }
}

/**
 * Resolve a code from manual input, racing the callback server.
 *
 * Runs a `manual_code` prompt concurrently with {@link startCallbackServer}'s
 * `waitForCode`; a manual code cancels the server wait and vice versa. Phase 2
 * times out via {@link getOAuthTimeoutMs}.
 *
 * @remarks The manual-input promise is intentionally left to settle in the
 *          background if phase 1 returns via the callback — it only mutates
 *          locals and calls `cancelWait`, which are no-ops by then.
 * @returns The code, `null` to fall through to the `text` prompt (timeout/no
 *          input), or rethrows the manual-input rejection.
 */
export async function resolveManualCode(
  callbackServer: Awaited<ReturnType<typeof startCallbackServer>>,
  interaction: AuthInteraction,
): Promise<null | string> {
  const signal = interaction.signal;
  throwIfLoginAborted(signal);
  let manualInput: string | undefined;
  let manualError: Error | undefined;

  // Runs concurrently with waitForCode so a manual code can cancel the server
  // wait. The .catch records the rejection for phase 2 and prevents an
  // unhandled rejection. We cannot await this promise before returning: the
  // prompt may resolve or reject only after the caller has moved on.
  const manualPromise = interaction
    .prompt({
      message: 'Enter the authorization code from the callback URL',
      placeholder: 'Authorization code',
      type: 'manual_code',
    })
    .then((input: string) => {
      manualInput = input;
      callbackServer.cancelWait();
      return input;
    })
    .catch((error: unknown) => {
      manualError = error instanceof Error ? error : new Error(String(error));
      callbackServer.cancelWait();
    });

  const abort = createAbortPromise(signal);
  const cancelOnAbort = (): void => {
    callbackServer.cancelWait();
  };
  signal?.addEventListener('abort', cancelOnAbort, { once: true });
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const result = await Promise.race([callbackServer.waitForCode(), abort.promise]);

    if (result?.code) return result.code;
    if (manualInput) return parseCodeFromInput(manualInput);

    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutTimer = setTimeout(() => {
        callbackServer.cancelWait();
        resolve(null);
      }, getOAuthTimeoutMs());
    });

    const winner = await Promise.race([manualPromise, timeoutPromise, abort.promise]);

    if (winner === null) {
      // Timeout — fall through to the text prompt in collectAuthCode.
      return null;
    }

    if (manualError) throw manualError;

    return manualInput ? parseCodeFromInput(manualInput) : null;
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    signal?.removeEventListener('abort', cancelOnAbort);
    abort.dispose();
  }
}

/**
 * Extract an authorization code from manual user input.
 *
 * @remarks Tries to parse `input` as a URL and read its `code` query param;
 *          if that fails, treats `input` as a raw code.
 */
export function parseCodeFromInput(input: string): string {
  try {
    const url = new URL(input);
    const code = url.searchParams.get('code');
    if (code) return code;
  } catch {
    // Not a URL, treat as raw code
  }
  return input;
}

// === Token Refresh ===

// Refresh retry policy for transient failures (429 rate limit, 5xx server
// errors). Total attempts (initial + retries).
const REFRESH_MAX_ATTEMPTS = 3;
const REFRESH_BACKOFF_BASE_MS = 1000;
// The auth rate limiter can ask for waits far beyond a usable UX (its window
// is 30 minutes), so Retry-After hints above this cap are not honored — the
// refresh fails fast instead of blocking the agent.
const REFRESH_RETRY_AFTER_CAP_MS = 60 * 1000;

/**
 * Refresh an expired access token via `POST /v1/auth/refresh`.
 *
 * @remarks Same `ACCESS_TOKEN_EXPIRY_BUFFER_MS` (60 s) expiry buffer as
 *          {@link exchangeToken}. When the server omits a new refresh token, the
 *          previous one is reused (`data.refresh_token || credentials.refresh`).
 *          Retries up to {@link REFRESH_MAX_ATTEMPTS} times on transient
 *          failures (HTTP 429 and 5xx), honoring a bounded `Retry-After`
 *          header and otherwise using exponential backoff. 4xx responses other
 *          than 429 are permanent and fail immediately.
 * @throws `Token refresh failed: <status> <body>` on a non-retryable status or
 *         after exhausting retries.
 * @throws `Invalid token response: ...` when the body isn't a valid Berget token response.
 */
export async function refreshBergetToken(
  credentials: OAuthCredential,
  signal?: AbortSignal,
): Promise<OAuthCredential> {
  const apiUrl = getApiUrl();

  for (let attempt = 1; ; attempt++) {
    throwIfAborted(signal);

    const response = await fetch(`${apiUrl}/v1/auth/refresh`, {
      body: JSON.stringify({
        refresh_token: credentials.refresh,
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
      signal,
    });

    if (response.ok) {
      const data: unknown = await response.json();
      if (!isBergetTokenResponse(data)) {
        throw new Error(
          'Invalid token response: expected { token: string, expires_in: number, refresh_token?: string }',
        );
      }

      return {
        access: data.token,
        expires: Date.now() + data.expires_in * 1000 - ACCESS_TOKEN_EXPIRY_BUFFER_MS,
        refresh: data.refresh_token || credentials.refresh,
        type: 'oauth',
      };
    }

    const errorText = await response.text();
    const error = new Error(`Token refresh failed: ${String(response.status)} ${errorText}`);

    if (!isRetryableRefreshStatus(response.status) || attempt >= REFRESH_MAX_ATTEMPTS) {
      throw error;
    }

    const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After'));
    // A Retry-After beyond the cap means the server wants a wait longer than a
    // user can tolerate (e.g. the 30-minute auth rate-limit window) — fail fast.
    if (retryAfterMs !== undefined && retryAfterMs > REFRESH_RETRY_AFTER_CAP_MS) {
      throw error;
    }

    await waitForRetry(retryAfterMs ?? REFRESH_BACKOFF_BASE_MS * 2 ** (attempt - 1), signal);
  }
}

// Milliseconds of setTimeout/setInterval precision Node coalesces — a wait
// scheduled this close to now resolves effectively immediately.
const IMMEDIATE_WAIT_MS = 1;

function scheduledWait(ms: number, callback: () => void): () => void {
  if (ms <= IMMEDIATE_WAIT_MS) {
    const immediate = setImmediate(callback);
    return () => {
      clearImmediate(immediate);
    };
  }
  const timer = setTimeout(callback, ms);
  return () => {
    clearTimeout(timer);
  };
}

function isRetryableRefreshStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  throw reason instanceof Error ? reason : new Error('Token refresh aborted');
}

function throwIfLoginAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Login cancelled');
  }
}

function createAbortPromise(signal?: AbortSignal): {
  dispose: () => void;
  promise: Promise<never>;
} {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    if (signal.aborted) {
      reject(new Error('Login cancelled'));
      return;
    }
    onAbort = (): void => {
      reject(new Error('Login cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return {
    dispose: () => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    },
    promise,
  };
}

/**
 * Parse a `Retry-After` header (delay-seconds or HTTP-date) into milliseconds.
 * Returns `undefined` when the header is missing or unparseable.
 */
export function parseRetryAfterMs(header: null | string): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return undefined;
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // The signal may have fired before this wait started (an already-aborted
    // signal never emits 'abort' again), so check synchronously on entry.
    if (signal?.aborted) {
      throwIfAborted(signal);
      return;
    }
    const onAbort = (): void => {
      cancel();
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    // setImmediate for sub-millisecond waits: vitest fake timers hang on
    // zero-delay setTimeout callbacks (never drained without an explicit
    // advanceTimersByTime), and setTimeout(0) is coalesced to ~1 ms anyway.
    const cancel = scheduledWait(ms, () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// === Token Response Validation ===

function isKeycloakTokenResponse(
  data: unknown,
): data is { access_token: string; expires_in: number; refresh_token: string } {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as Record<string, unknown>).access_token === 'string' &&
    typeof (data as Record<string, unknown>).expires_in === 'number' &&
    typeof (data as Record<string, unknown>).refresh_token === 'string'
  );
}

function isBergetTokenResponse(
  data: unknown,
): data is { expires_in: number; refresh_token?: string; token: string } {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as Record<string, unknown>).token === 'string' &&
    typeof (data as Record<string, unknown>).expires_in === 'number'
  );
}

// === Callback Server ===

/**
 * Start the local OAuth callback server on the loopback address
 * (`CALLBACK_HOST`:`CALLBACK_PORT`).
 *
 * @remarks Binds `127.0.0.1` explicitly rather than `localhost` to avoid IPv6
 *          dual-stack mismatch (`localhost` resolving to `::1` while the server
 *          binds `127.0.0.1`). The bind address is not runtime-configurable.
 * @returns An object with `cancelWait`, `close`, and `waitForCode`.
 * @throws `Port <CALLBACK_PORT> is already in use` on `EADDRINUSE`.
 */
export function startCallbackServer(expectedState: string): Promise<{
  cancelWait: () => void;
  close: () => void;
  waitForCode: () => Promise<CallbackResult | null>;
}> {
  return new Promise((resolve, reject) => {
    // Returns whether this call was the one that settled the wait, so the
    // handler can tell the browser when its code is no longer wanted.
    let settleWait: ((value: CallbackResult | null) => boolean) | null = null;
    let settled = false;

    const activeSockets = new Set<Socket>();

    const waitForCodePromise = new Promise<CallbackResult | null>((resolve) => {
      settleWait = (value: CallbackResult | null): boolean => {
        if (settled) return false;
        settled = true;
        resolve(value);
        return true;
      };
    });

    const server = http.createServer((request, res) => {
      if (settleWait) {
        handleOAuthRequest(request, res, expectedState, settleWait);
      }
    });

    server.on('connection', (socket: Socket) => {
      activeSockets.add(socket);
      socket.once('close', () => activeSockets.delete(socket));
    });

    server.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        reject(
          new Error(
            `Port ${String(CALLBACK_PORT)} is already in use. Close other applications using this port.`,
          ),
        );
      } else {
        reject(error);
      }
    });

    server.listen(CALLBACK_PORT, CALLBACK_HOST, () => {
      const timeout = setTimeout(() => {
        settleWait?.(null);
      }, getOAuthTimeoutMs());

      resolve({
        cancelWait: () => {
          clearTimeout(timeout);
          settleWait?.(null);
        },
        close: () => {
          clearTimeout(timeout);
          for (const socket of activeSockets) {
            socket.destroy();
          }
          activeSockets.clear();
          server.close();
        },
        waitForCode: () => waitForCodePromise,
      });
    });
  });
}

function handleOAuthRequest(
  request: http.IncomingMessage,
  res: http.ServerResponse,
  expectedState: string,
  settleWait: (value: CallbackResult | null) => boolean,
): void {
  try {
    const parsed = new URL(request.url || '/', 'http://localhost');
    if (parsed.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { Connection: 'close', 'Content-Type': 'text/html; charset=utf-8' });
      res.end(oauthResponseHtml(false, 'Not found.'));
      return;
    }
    const code = parsed.searchParams.get('code');
    const state = parsed.searchParams.get('state');
    const error = parsed.searchParams.get('error');

    if (error) {
      res.writeHead(400, { Connection: 'close', 'Content-Type': 'text/html; charset=utf-8' });
      res.end(oauthResponseHtml(false, error));
      settleWait(null);
      return;
    }
    if (!code || !state) {
      res.writeHead(400, { Connection: 'close', 'Content-Type': 'text/html; charset=utf-8' });
      res.end(oauthResponseHtml(false, 'Missing authorization code.'));
      settleWait(null);
      return;
    }
    if (state !== expectedState) {
      res.writeHead(400, { Connection: 'close', 'Content-Type': 'text/html; charset=utf-8' });
      res.end(oauthResponseHtml(false, 'State mismatch. Please try again.'));
      settleWait(null);
      return;
    }

    if (!settleWait({ code })) {
      res.writeHead(409, { Connection: 'close', 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        oauthResponseHtml(
          false,
          'This login attempt has already finished. Return to Pi and paste the code from the address bar, or start again.',
        ),
      );
      return;
    }

    res.writeHead(200, { Connection: 'close', 'Content-Type': 'text/html; charset=utf-8' });
    res.end(oauthResponseHtml(true, 'You can close this window and return to Pi.'));
  } catch {
    res.writeHead(500, { Connection: 'close', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Internal error');
  }
}

/**
 * Build the browser-facing success/failure response page for the callback.
 */
export function oauthResponseHtml(success: boolean, message: string): string {
  const color = success ? '#4ade80' : '#f87171';
  const bg = success ? 'rgba(74,222,128,0.3)' : 'rgba(248,113,113,0.3)';
  const title = success ? 'Authentication Successful' : 'Authentication Failed';
  const icon = success
    ? `<polyline points="20 6 9 17 4 12"/>`
    : `<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Berget - ${title}</title><style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;background:linear-gradient(135deg,#0f0f1a,#1a1a2e 50%,#16213e);color:#fff}.container{text-align:center;padding:3rem;max-width:400px}.icon{width:80px;height:80px;background:linear-gradient(135deg,${color},${color});border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 1.5rem;box-shadow:0 4px 20px ${bg}}.icon svg{width:40px;height:40px;stroke:#fff;stroke-width:3;fill:none}h1{font-size:1.5rem;font-weight:600;margin-bottom:.75rem}p{color:#94a3b8;font-size:.95rem;line-height:1.5}.brand{margin-top:2rem;opacity:.5;font-size:.8rem;letter-spacing:.05em}</style></head><body><div class="container"><div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor">${icon}</svg></div><h1>${title}</h1><p>${escapeHtml(message)}</p><div class="brand">BERGET</div></div></body></html>`;
}

/**
 * Escape a string for safe interpolation as HTML text content.
 *
 * @remarks Safe for HTML **text content only** — do NOT reuse in an attribute
 *          context, since single quotes are not escaped and this would introduce
 *          an XSS sink.
 */
function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// === Helpers ===

/**
 * Normalize a `RequestInfo | URL` input to a URL string.
 */
export function resolveInputUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function base64URLEncode(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let string_ = '';
  for (const byte of bytes) {
    string_ += String.fromCodePoint(byte);
  }
  return btoa(string_).replaceAll('+', '-').replaceAll('/', '_').split('=')[0];
}

function generateRandomString(): string {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array, (b) => b.toString(16).padStart(2, '0')).join('');
}

function getApiUrl(): string {
  return process.env.BERGET_API_URL || 'https://api.berget.ai';
}

function getAuthUrl(): string {
  return process.env.BERGET_AUTH_URL || 'https://auth.berget.ai';
}

function getInferenceUrl(): string {
  return process.env.BERGET_INFERENCE_URL || 'https://api.berget.ai/v1';
}

// === Extension Entry Point ===

/**
 * Pi extension entry point. Pi awaits this async factory during startup so
 * model discovery and provider registration complete before the first prompt
 * or `pi --list-models`. Registers the `berget` provider with OpenAI-compatible
 * streaming, the inference base URL, the OAuth login/refresh functions, and
 * the System One classifier transport.
 */
export default async function (pi: ExtensionAPI): Promise<void> {
  // One shared deadline bounds both startup catalog requests so a hanging
  // network call cannot stall Pi startup.
  const startupSignal = AbortSignal.timeout(STARTUP_FETCH_TIMEOUT_MS);
  // Unconditional startup fetch preserves `pi --list-models` visibility for
  // unauthenticated users. On failure or timeout, fall back to the static
  // snapshot so a catalog outage never prevents the provider from registering.
  // `createProvider({ models: [] })` would leave the catalog empty for
  // logged-out users because `Models.refresh` skips providers with no
  // resolved credential.
  const models = await fetchBergetModels(startupSignal).catch(() => fallbackBergetModels());

  // Classifiers only come from the live catalog. When pi does not expose the
  // System One transport (loadSystemOneClassify), or the catalog fetch fails,
  // the provider loads without classifiers — chat models are unaffected.
  const classify = await loadSystemOneClassify();
  const classifiers: ClassifierModel<'typesafe-system-one'>[] =
    classify === undefined ? [] : await fetchBergetClassifiers(startupSignal).catch(() => []);

  pi.registerProvider(
    createProvider({
      api: openAICompletionsApi(),
      auth: {
        apiKey: envApiKeyAuth('Berget AI', ['BERGET_API_KEY']),
        oauth: bergetOAuthAuth(),
      },
      baseUrl: getInferenceUrl(),
      classifiers: classify === undefined ? undefined : { 'typesafe-system-one': { classify } },
      // `fetchModels` is the `ModelsStore`-persisted refresh path. It returns
      // every model type (chat + classifiers, all pi-ai `ProviderModel`s), so
      // `createProvider` persists and statically restores the whole overlay and
      // merges it over the startup baseline by type + id. Classifiers therefore
      // refresh wherever pi calls `refreshModels` (e.g. the model selector), not
      // only at startup. A failing classifier fetch must not block the chat
      // refresh, so it degrades to chat-only; cancellation is rethrown instead
      // of being persisted as an empty classifier catalog.
      fetchModels: async (context) => {
        const chat = await fetchBergetModels(context.signal);
        let classifiers: ClassifierModel<'typesafe-system-one'>[] = [];
        if (classify !== undefined) {
          try {
            classifiers = await fetchBergetClassifiers(context.signal);
          } catch (error) {
            if (context.signal.aborted) throw error;
          }
        }
        return [...chat, ...classifiers];
      },
      id: 'berget',
      models: [...models, ...classifiers],
      name: 'Berget AI',
    }),
  );
}

/**
 * Build the Berget {@link OAuthAuth} by adapting the PKCE login/refresh flow to
 * `createProvider`'s `login`/`refresh`/`toAuth` shape.
 *
 * @remarks `toAuth` replaces the legacy `getApiKey: (cred) => cred.access` —
 *          the stored OAuth access token becomes the request `apiKey`.
 */
function bergetOAuthAuth(): OAuthAuth {
  return {
    isSubscription: true,
    login: (interaction: AuthInteraction) => loginBerget(interaction),
    loginLabel: 'Sign in with Berget Code',
    name: 'Berget AI',
    refresh: (credential: OAuthCredential, signal?: AbortSignal) =>
      refreshBergetToken(credential, signal),
    toAuth: (credential: OAuthCredential) => Promise.resolve({ apiKey: credential.access }),
  };
}
