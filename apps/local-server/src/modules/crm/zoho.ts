// Zoho CRM Authentication and API Integration

type Token = {
  value: string;
  until: number;
};

export class ZohoCrmError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly retryable: boolean;

  constructor(message: string, opts?: { status?: number; code?: string; retryable?: boolean }) {
    super(message);
    this.name = 'ZohoCrmError';
    this.status = opts?.status;
    this.code = opts?.code;
    this.retryable = opts?.retryable ?? true;
  }
}

let cached: Token | undefined;
let pending: Promise<Token> | undefined;

export function isZohoCrmEnabled(): boolean {
  return process.env.ZOHO_CRM_ENABLED === 'true';
}

export function getZohoChatModule(): string {
  const mod = process.env.ZOHO_MODULE_CHAT?.trim() || 'Notes';
  if (!/^[A-Za-z0-9_]+$/.test(mod)) {
    throw new ZohoCrmError('Invalid ZOHO_MODULE_CHAT module name', { retryable: false });
  }
  return mod;
}

// Read environment variables
function required(key: string): string {
  const value = process.env[key]?.trim();

  if (!value) {
    throw new ZohoCrmError('Missing environment variable: ' + key, { retryable: false });
  }

  return value;
}

function getZohoEndpoints(): { accountsUrl: string; apiBaseUrl: string } {
  const dc = (process.env.ZOHO_DC?.trim() || 'in').toLowerCase();
  const map: Record<string, { accountsUrl: string; apiBaseUrl: string }> = {
    in: { accountsUrl: 'https://accounts.zoho.in/oauth/v2/token', apiBaseUrl: 'https://www.zohoapis.in/crm/v8/' },
    com: { accountsUrl: 'https://accounts.zoho.com/oauth/v2/token', apiBaseUrl: 'https://www.zohoapis.com/crm/v8/' },
    eu: { accountsUrl: 'https://accounts.zoho.eu/oauth/v2/token', apiBaseUrl: 'https://www.zohoapis.eu/crm/v8/' },
    'com.au': {
      accountsUrl: 'https://accounts.zoho.com.au/oauth/v2/token',
      apiBaseUrl: 'https://www.zohoapis.com.au/crm/v8/',
    },
    jp: { accountsUrl: 'https://accounts.zoho.jp/oauth/v2/token', apiBaseUrl: 'https://www.zohoapis.jp/crm/v8/' },
    ca: { accountsUrl: 'https://accounts.zohocloud.ca/oauth/v2/token', apiBaseUrl: 'https://www.zohoapis.ca/crm/v8/' },
  };
  const endpoints = map[dc];
  if (!endpoints) {
    throw new ZohoCrmError('Unsupported ZOHO_DC data centre: ' + dc, { retryable: false });
  }
  return endpoints;
}

// Generate a new access token
async function refresh(): Promise<Token> {
  const { accountsUrl, apiBaseUrl } = getZohoEndpoints();

  const response = await fetch(accountsUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: required('ZOHO_CLIENT_ID'),
      client_secret: required('ZOHO_CLIENT_SECRET'),
      refresh_token: required('ZOHO_REFRESH_TOKEN'),
    }),
  });

  const data = (await response.json()) as {
    access_token?: string;
    expires_in?: number;
    api_domain?: string;
    error?: string;
  };

  if (!response.ok || !data.access_token || !data.expires_in) {
    throw new ZohoCrmError('Zoho access token generation failed: ' + (data.error ?? response.status), {
      status: response.status,
      code: data.error,
      retryable: response.status >= 500 || response.status === 429,
    });
  }

  const expectedOrigin = new URL(apiBaseUrl).origin;
  if (data.api_domain && data.api_domain !== expectedOrigin) {
    throw new ZohoCrmError('Unexpected Zoho data centre: ' + data.api_domain, { retryable: false });
  }

  cached = {
    value: data.access_token,
    until: Date.now() + (data.expires_in - 60) * 1000,
  };

  return cached;
}

// Get existing token or generate a new one
function token(): Promise<Token> {
  if (cached && Date.now() < cached.until) {
    return Promise.resolve(cached);
  }

  return (pending ??= refresh().finally(() => {
    pending = undefined;
  }));
}

function assertAllowedPath(path: string): void {
  const cleanPath = path.split('?')[0] ?? '';
  const chatModule = getZohoChatModule();
  const isStandardAllowed =
    /^Customers\/(upsert|[0-9]+\/(Notes|Attachments))$/.test(cleanPath) ||
    /^Vehicles\/upsert$/.test(cleanPath) ||
    (chatModule !== 'Notes' && cleanPath === `${chatModule}/upsert`);

  if (!isStandardAllowed) {
    throw new ZohoCrmError('Unexpected CRM endpoint: ' + cleanPath, { retryable: false });
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// Zoho API response structure
type ZohoResult = {
  data?: Array<{
    status?: string;
    code?: string;
    message?: string;
    details?: {
      id?: string;
    };
  }>;
  code?: string;
  message?: string;
};

/**
 * Send authenticated GET request to Zoho CRM (handles 401 token refresh & 429 rate limits).
 */
export async function zohoGet<T = unknown>(path: string): Promise<T | null> {
  if (!isZohoCrmEnabled()) {
    throw new ZohoCrmError('CRM synchronization disabled', { retryable: false });
  }

  assertAllowedPath(path);
  const { apiBaseUrl } = getZohoEndpoints();

  for (let attempt = 0; attempt < 3; attempt++) {
    const auth = await token();
    const response = await fetch(apiBaseUrl + path, {
      method: 'GET',
      headers: {
        Authorization: 'Zoho-oauthtoken ' + auth.value,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });

    if (response.status === 401) {
      if (cached === auth) cached = undefined;
      if (attempt < 2) continue;
      throw new ZohoCrmError('Zoho authorization failed (401)', { status: 401, retryable: true });
    }

    if (response.status === 429) {
      const retryAfterSec = Number(response.headers.get('retry-after') ?? '0');
      const waitMs = Math.min(10000, retryAfterSec > 0 ? retryAfterSec * 1000 : 1500 * (attempt + 1));
      if (attempt < 2) {
        await sleep(waitMs);
        continue;
      }
      throw new ZohoCrmError('Zoho CRM rate limit exceeded (429)', { status: 429, code: 'RATE_LIMIT', retryable: true });
    }

    if (response.status === 204) {
      return null;
    }

    const data = (await response.json()) as T & { code?: string; message?: string };
    if (!response.ok) {
      throw new ZohoCrmError(
        `Zoho CRM GET failed: ${data?.code ?? response.status} ${data?.message ?? ''}`.trim(),
        {
          status: response.status,
          code: data?.code,
          retryable: response.status >= 500,
        }
      );
    }

    return data;
  }

  throw new ZohoCrmError('Zoho CRM GET failed after retries', { retryable: true });
}

// Send POST request to Zoho CRM
export async function zohoPost(
  path: string,
  payload: Record<string, unknown> | FormData
): Promise<string> {
  if (!isZohoCrmEnabled()) {
    throw new ZohoCrmError('CRM synchronization disabled', { retryable: false });
  }

  assertAllowedPath(path);
  const { apiBaseUrl } = getZohoEndpoints();

  // Support JSON data and file uploads
  const isFormData = payload instanceof FormData;
  const body = isFormData ? payload : JSON.stringify(payload);

  // Retry on expired access token (401) or rate limits (429)
  for (let attempt = 0; attempt < 3; attempt++) {
    const auth = await token();

    const headers = new Headers({
      Authorization: 'Zoho-oauthtoken ' + auth.value,
    });

    if (!isFormData) {
      headers.set('Content-Type', 'application/json');
    }

    const response = await fetch(apiBaseUrl + path, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });

    // Handle expired access token
    if (response.status === 401) {
      if (cached === auth) {
        cached = undefined;
      }
      if (attempt < 2) {
        continue;
      }
      throw new ZohoCrmError('Zoho authorization failed (401)', { status: 401, retryable: true });
    }

    // Handle Zoho API rate limits
    if (response.status === 429) {
      const retryAfterSec = Number(response.headers.get('retry-after') ?? '0');
      const waitMs = Math.min(10000, retryAfterSec > 0 ? retryAfterSec * 1000 : 1500 * (attempt + 1));
      if (attempt < 2) {
        await sleep(waitMs);
        continue;
      }
      throw new ZohoCrmError('Zoho CRM rate limit exceeded (429)', { status: 429, code: 'RATE_LIMIT', retryable: true });
    }

    const data = (await response.json()) as ZohoResult;
    const row = data?.data?.[0];

    // Check API response
    if (!response.ok || row?.status !== 'success' || !row.details?.id) {
      const code = row?.code ?? data?.code ?? String(response.status);
      const msg = row?.message ?? data?.message ?? '';
      const nonRetryable = ['INVALID_MODULE', 'INVALID_DATA', 'MANDATORY_NOT_FOUND', 'OAUTH_SCOPE_MISMATCH'].includes(
        String(code)
      );
      throw new ZohoCrmError(`Zoho CRM request failed: ${code}${msg ? ` (${msg})` : ''}`, {
        status: response.status,
        code,
        retryable: !nonRetryable || response.status >= 500,
      });
    }

    // Return CRM record ID
    return row.details.id;
  }

  throw new ZohoCrmError('Zoho authorization failed', { retryable: true });
}
