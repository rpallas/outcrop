/** Port the edit dev server listens on inside the MicroVM. */
export const DEFAULT_MICROVM_PROXY_PORT = "3000";

/** Headers the viewer-request function sets. Names are lowercase, as CloudFront presents them. */
export const MicrovmProxyHeader = {
  /** MicroVM proxy credential. The browser never sends this. */
  auth: "x-aws-proxy-auth",
  /** Port inside the MicroVM. The CloudFront origin itself stays HTTPS on 443. */
  port: "x-aws-proxy-port",
} as const;

/**
 * Key suffix for the address, port and expiry. The key is the viewer host plus
 * this suffix. The token is a second key so it can use the whole 1 KB value.
 */
export const MICROVM_ROUTE_KEY_SUFFIX = "#route";

/** Key suffix for the raw proxy token. The key is the viewer host plus this suffix. */
export const MICROVM_TOKEN_KEY_SUFFIX = "#token";

/** Marker the waiting page carries so its own retry can tell itself from the app. */
export const EDIT_SESSION_WAIT_MARKER = "microvm-session-wait";

/** How long the waiting page retries before it gives up. */
export const EDIT_SESSION_WAIT_MS = 90_000;

/**
 * Successful responses required in a row before the waiting page loads the app.
 * A new key does not become visible to every edge request at the same moment.
 */
export const EDIT_SESSION_READY_STREAK = 3;

/**
 * Viewer hostname used as the session key. Lowercase, no port, no trailing dot.
 * Returns undefined for empty or non-DNS values so a client cannot smuggle an
 * arbitrary lookup key through the Host header.
 */
export const normalizeViewerHost = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  const withoutPort = value.replace(/:\d+$/, "");
  const host = withoutPort.trim().replace(/\.$/, "").toLowerCase();
  if (!host || !/^[a-z0-9.-]+$/.test(host)) return undefined;
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return undefined;
  return host;
};

/** Hostname CloudFront should dial. Only an https origin with no path or userinfo. */
export const microvmOriginHost = (endpoint: string): string | undefined => {
  const trimmed = endpoint.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.pathname !== "" && url.pathname !== "/") return undefined;
  if (url.search || url.hash) return undefined;
  return normalizeViewerHost(url.hostname);
};

/** KeyValueStore key for the address, port and expiry of one viewer host. */
export const microvmRouteKey = (hostname: string): string => {
  const host = normalizeViewerHost(hostname);
  if (!host) throw new Error("Edit session route hostname is invalid");
  return `${host}${MICROVM_ROUTE_KEY_SUFFIX}`;
};

/** KeyValueStore key for the proxy token of one viewer host. */
export const microvmTokenKey = (hostname: string): string => {
  const host = normalizeViewerHost(hostname);
  if (!host) throw new Error("Edit session route hostname is invalid");
  return `${host}${MICROVM_TOKEN_KEY_SUFFIX}`;
};

const proxyPort = (port: string | undefined): string | undefined => {
  const value = port ?? DEFAULT_MICROVM_PROXY_PORT;
  if (!/^[1-9]\d{0,4}$/.test(value)) return undefined;
  if (Number(value) > 65535) return undefined;
  return value;
};

/**
 * JSON stored at {@link microvmRouteKey}. The token is not included: it is
 * stored on its own key so a long token still fits in 1 KB.
 */
export const microvmRouteValue = (route: {
  readonly domain: string;
  readonly port?: string;
  readonly expiresAt: number;
}): string => {
  const domain = microvmOriginHost(route.domain);
  if (!domain) throw new Error("Edit session route domain is invalid");
  const port = proxyPort(route.port);
  if (!port) throw new Error("Edit session route port is invalid");
  if (!Number.isFinite(route.expiresAt)) throw new Error("Edit session route expiry is invalid");
  return JSON.stringify({ domain, port, expiresAt: route.expiresAt });
};
