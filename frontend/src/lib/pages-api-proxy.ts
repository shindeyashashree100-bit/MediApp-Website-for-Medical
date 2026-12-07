const REQUEST_HEADERS_TO_FORWARD = [
  'accept',
  'content-type',
  'cookie',
  'origin',
  'x-csrf-token',
] as const;
const VISITOR_IP_ASSERTION_SECRET_HEADER = 'x-mediapp-visitor-ip';
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

type WorkerHeaders = Headers & {
  getAll?: (name: string) => string[];
  getSetCookie?: () => string[];
};

type RequestInitWithDuplex = RequestInit & { duplex?: 'half' };
type UpstreamFetch = (request: Request) => Promise<Response>;
export type ProxyEnvironment = 'production' | 'preview' | 'development';
type ProxyDeploymentEnvironment = ProxyEnvironment | 'invalid';
export interface PagesApiProxyOptions {
  environment: ProxyDeploymentEnvironment;
  apiOrigin?: string;
  assertionSecret?: string;
}
export interface PagesApiBindings {
  MEDIAPP_API_ORIGIN_PRODUCTION?: string;
  MEDIAPP_API_ORIGIN_PREVIEW?: string;
  MEDIAPP_API_ORIGIN_DEVELOPMENT?: string;
  AUTH_PROXY_IP_ASSERTION_SECRET_PRODUCTION?: string;
  AUTH_PROXY_IP_ASSERTION_SECRET_PREVIEW?: string;
  MEDIAPP_PAGES_ENV?: string;
}

export function pagesApiProxyOptionsFromBindings(env: PagesApiBindings): PagesApiProxyOptions {
  const configuredEnvironment = env.MEDIAPP_PAGES_ENV;
  const environment: ProxyDeploymentEnvironment = configuredEnvironment === undefined || configuredEnvironment === 'production'
    ? 'production'
    : configuredEnvironment === 'preview' || configuredEnvironment === 'development'
      ? configuredEnvironment
      : 'invalid';

  if (environment === 'production') {
    return {
      environment,
      apiOrigin: env.MEDIAPP_API_ORIGIN_PRODUCTION,
      assertionSecret: env.AUTH_PROXY_IP_ASSERTION_SECRET_PRODUCTION,
    };
  }
  if (environment === 'preview') {
    return {
      environment,
      apiOrigin: env.MEDIAPP_API_ORIGIN_PREVIEW,
      assertionSecret: env.AUTH_PROXY_IP_ASSERTION_SECRET_PREVIEW,
    };
  }
  return {
    environment,
    apiOrigin: env.MEDIAPP_API_ORIGIN_DEVELOPMENT ?? 'http://127.0.0.1:5000',
  };
}

const minimumAssertionSecretLength = 32;

function isValidApiOrigin(value: string | undefined, environment: ProxyDeploymentEnvironment): value is string {
  if (!value || environment === 'invalid') return false;
  try {
    const parsed = new URL(value);
    if (parsed.origin !== value || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return false;
    }
    if (environment === 'development' && parsed.protocol === 'http:') {
      return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    }
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeVisitorIp(value: string | null): string | undefined {
  if (!value || value !== value.trim() || value.includes('%')) return undefined;
  const octets = value.split('.');
  if (octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)) {
    return octets.map((octet) => String(Number(octet))).join('.');
  }
  try {
    const hostname = new URL(`http://[${value}]/`).hostname;
    return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1).toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

async function makeVisitorIpAssertion(
  request: Request,
  headers: Headers,
  secret: string | undefined,
): Promise<void> {
  if (!secret || secret.length < minimumAssertionSecretLength) return;
  // Cloudflare overwrites CF-Connecting-IP at ingress. Do not use browser forwarding headers.
  const ip = normalizeVisitorIp(request.headers.get('CF-Connecting-IP'));
  if (!ip) return;

  const timestamp = String(Math.floor(Date.now() / 1000));
  const path = new URL(request.url).pathname;
  const message = `${ip}\n${timestamp}\n${request.method.toUpperCase()}\n${path}`;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  const signatureHex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
  headers.set('X-MediApp-Visitor-IP', ip);
  headers.set('X-MediApp-Visitor-Timestamp', timestamp);
  headers.set('X-MediApp-Visitor-Signature', signatureHex);
}

function getSetCookieValues(headers: Headers): string[] {
  const workerHeaders = headers as WorkerHeaders;
  if (workerHeaders.getAll) return workerHeaders.getAll('Set-Cookie');
  if (workerHeaders.getSetCookie) return workerHeaders.getSetCookie();

  const singleCookie = headers.get('Set-Cookie');
  return singleCookie ? [singleCookie] : [];
}

async function makeUpstreamRequest(request: Request, apiOrigin: string, assertionSecret?: string): Promise<Request> {
  const incomingUrl = new URL(request.url);
  const upstreamUrl = new URL(`${incomingUrl.pathname}${incomingUrl.search}`, `${apiOrigin}/`);
  const headers = new Headers();

  for (const name of REQUEST_HEADERS_TO_FORWARD) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // Identity headers are generated here; browser-supplied versions are never copied.
  await makeVisitorIpAssertion(request, headers, assertionSecret);

  const hasBody = !['GET', 'HEAD'].includes(request.method.toUpperCase());
  const init: RequestInitWithDuplex = {
    method: request.method,
    headers,
    redirect: 'manual',
    cache: 'no-store',
    signal: request.signal,
    ...(hasBody && request.body ? { body: request.body, duplex: 'half' } : {}),
  };

  return new Request(upstreamUrl, init);
}

function makeProxyResponse(upstream: Response): Response {
  const headers = new Headers();
  const isRedirect = upstream.status >= 300 && upstream.status < 400;

  upstream.headers.forEach((value, name) => {
    const normalizedName = name.toLowerCase();
    if (normalizedName === 'set-cookie' || normalizedName === 'cache-control' || HOP_BY_HOP_HEADERS.has(normalizedName)) return;
    // Do not let a backend redirect send the browser to the Render hostname.
    if (isRedirect && normalizedName === 'location') return;
    // These can override the intended no-cache behavior at Cloudflare's edge.
    if (normalizedName === 'cdn-cache-control' || normalizedName === 'cloudflare-cdn-cache-control') return;
    headers.append(name, value);
  });

  for (const cookie of getSetCookieValues(upstream.headers)) {
    headers.append('Set-Cookie', cookie);
  }
  headers.set('Cache-Control', 'private, no-store');

  const bodyForbidden = [204, 205, 304].includes(upstream.status);
  return new Response(bodyForbidden ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export async function proxyApiRequest(
  request: Request,
  upstreamFetch: UpstreamFetch = fetch,
  options: PagesApiProxyOptions = { environment: 'production' },
): Promise<Response> {
  const apiOrigin = options.apiOrigin
    ?? (options.environment === 'development' ? 'http://127.0.0.1:5000' : undefined);
  const hasValidSecret = typeof options.assertionSecret === 'string'
    && options.assertionSecret.length >= minimumAssertionSecretLength;
  const requiresSecret = options.environment === 'production' || options.environment === 'preview';

  if (!isValidApiOrigin(apiOrigin, options.environment)
    || (requiresSecret && !hasValidSecret)
    || (options.assertionSecret !== undefined && !hasValidSecret)) {
    return new Response(JSON.stringify({
      success: false,
      error: { code: 'API_PROXY_CONFIGURATION_ERROR', message: 'The API proxy is not configured.' },
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      },
    });
  }

  try {
    return makeProxyResponse(await upstreamFetch(await makeUpstreamRequest(
      request,
      apiOrigin,
      hasValidSecret ? options.assertionSecret : undefined,
    )));
  } catch {
    return new Response(JSON.stringify({
      success: false,
      error: { code: 'API_UPSTREAM_UNAVAILABLE', message: 'The API is temporarily unavailable.' },
    }), {
      status: 502,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      },
    });
  }
}
