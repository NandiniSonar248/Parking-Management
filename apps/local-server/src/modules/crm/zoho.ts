// Zoho CRM Authentication and API Integration

type Token = {
  value: string;
  until: number;
};

let cached: Token | undefined;
let pending: Promise<Token> | undefined;

// Read environment variables
function required(key: string): string {
  const value = process.env[key]?.trim();

  if (!value) {
    throw new Error("Missing environment variable: " + key);
  }

  return value;
}

// Generate a new access token
async function refresh(): Promise<Token> {

  const response = await fetch(
    "https://accounts.zoho.in/oauth/v2/token",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),

      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: required("ZOHO_CLIENT_ID"),
        client_secret: required("ZOHO_CLIENT_SECRET"),
        refresh_token: required("ZOHO_REFRESH_TOKEN")
      })
    }
  );

  const data = await response.json() as {
    access_token?: string;
    expires_in?: number;
    api_domain?: string;
  };

  if (!response.ok || !data.access_token || !data.expires_in) {
    throw new Error("Zoho access token generation failed");
  }

  if (
    data.api_domain &&
    data.api_domain !== "https://www.zohoapis.in"
  ) {
    throw new Error("Unexpected Zoho data centre");
  }

  cached = {
    value: data.access_token,
    until: Date.now() + (data.expires_in - 60) * 1000
  };

  return cached;
}

// Get existing token or generate a new one
function token(): Promise<Token> {

  if (cached && Date.now() < cached.until) {
    return Promise.resolve(cached);
  }

  return pending ??= refresh().finally(() => {
    pending = undefined;
  });
}

// Zoho API response structure
type ZohoResult = {
  data?: Array<{
    status?: string;
    code?: string;
    details?: {
      id?: string;
    };
  }>;
  code?: string;
};

// Send POST request to Zoho CRM
export async function zohoPost(
  path: string,
  payload: Record<string, unknown> | FormData
): Promise<string> {

  if (process.env.ZOHO_CRM_ENABLED !== "true") {
    throw new Error("CRM synchronization disabled");
  }

  if (required("ZOHO_DC") !== "in") {
    throw new Error("Expected India data centre");
  }

  // Allow only required CRM endpoints
  if (
    !/^Customers\/(upsert|[0-9]+\/(Notes|Attachments))$/.test(path)
  ) {
    throw new Error("Unexpected CRM endpoint");
  }

  // Support JSON data and file uploads
  const isFormData = payload instanceof FormData;

  const body = isFormData
    ? payload
    : JSON.stringify(payload);

  // Retry once if access token expires
  for (let attempt = 0; attempt < 2; attempt++) {

    const auth = await token();

    const headers = new Headers({
      Authorization: "Zoho-oauthtoken " + auth.value
    });

    if (!isFormData) {
      headers.set("Content-Type", "application/json");
    }

    const response = await fetch(
      "https://www.zohoapis.in/crm/v8/" + path,
      {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(60000)
      }
    );

    // Handle expired access token
    if (response.status === 401) {

      if (cached === auth) {
        cached = undefined;
      }

      if (attempt === 0) {
        continue;
      }
    }

    const data = await response.json() as ZohoResult;

    const row = data?.data?.[0];

    // Check API response
    if (
      !response.ok ||
      row?.status !== "success" ||
      !row.details?.id
    ) {
      throw new Error(
        "Zoho CRM request failed: " +
        (row?.code ?? data?.code ?? response.status)
      );
    }

    // Return CRM record ID
    return row.details.id;
  }

  throw new Error("Zoho authorization failed");
}