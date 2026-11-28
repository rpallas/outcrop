import type {
  CloudFrontHeaders,
  CloudFrontRequest,
  CloudFrontRequestEvent,
  CloudFrontRequestResult,
  CloudFrontResultResponse,
} from "aws-lambda";

/**
 * DynamoDB item written by the dashboard and read by the origin-request function.
 * `hostname` is the partition key: the viewer host `<slug>.edit.<base>`, normalised
 * by `normalizeViewerHost`.
 */
export const MicrovmSessionAttribute = {
  hostname: "hostname",
  endpoint: "endpoint",
  token: "token",
  port: "port",
  expiresAt: "expiresAt",
} as const;

/** Headers the origin-request function sets or reads. Names are lowercase, as CloudFront presents them. */
export const MicrovmProxyHeader = {
  /** Copied from the viewer `Host` by the viewer-request function. */
  viewerHost: "x-viewer-host",
  /** MicroVM proxy credential. The browser never sends this. */
  auth: "x-aws-proxy-auth",
  /** Port inside the MicroVM. The CloudFront origin itself stays HTTPS on 443. */
  port: "x-aws-proxy-port",
} as const;

/** Port the spike used for `next dev` inside the MicroVM. */
export const DEFAULT_MICROVM_PROXY_PORT = "3000";

/** One edit session, as stored for a single viewer hostname. */
export interface MicrovmSessionRecord {
  /** MicroVM proxy hostname. An `https://` URL whose host is that name is also accepted. */
  readonly endpoint: string;
  /** Value of `X-aws-proxy-auth`. */
  readonly token: string;
  /** Value of `X-aws-proxy-port`. Defaults to `3000` when omitted. */
  readonly port?: string;
  /** Unix time in seconds. The function refuses the record at and after this instant. */
  readonly expiresAt?: number;
}

export type MicrovmSessionLookup = (hostname: string) => Promise<MicrovmSessionRecord | undefined>;

const textResponse = (
  status: string,
  statusDescription: string,
  body: string,
): CloudFrontResultResponse => ({
  status,
  statusDescription,
  body,
  headers: {
    "content-type": [{ key: "Content-Type", value: "text/plain; charset=utf-8" }],
    "cache-control": [{ key: "Cache-Control", value: "no-store" }],
  },
});

export const headerValue = (headers: CloudFrontHeaders, name: string): string | undefined =>
  headers[name]?.[0]?.value;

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

/**
 * Remember the viewer Host on `X-Viewer-Host`. `AllViewerExceptHostHeader` replaces
 * Host with the origin domain before the origin-request function runs, so the
 * viewer-request function has to copy it first. A client-supplied value is overwritten.
 */
export const captureViewerHost = (request: CloudFrontRequest): CloudFrontRequest => {
  const host = normalizeViewerHost(headerValue(request.headers, "host"));
  const headers: CloudFrontHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (name !== MicrovmProxyHeader.viewerHost && value) headers[name] = value;
  }
  if (host) {
    headers[MicrovmProxyHeader.viewerHost] = [{ key: "X-Viewer-Host", value: host }];
  }
  request.headers = headers;
  return request;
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

const proxyPort = (port: string | undefined): string | undefined => {
  const value = port ?? DEFAULT_MICROVM_PROXY_PORT;
  if (!/^[1-9]\d{0,4}$/.test(value)) return undefined;
  if (Number(value) > 65535) return undefined;
  return value;
};

/**
 * Point the custom origin at the session endpoint and attach the proxy headers.
 * Other headers, including the WebSocket upgrade headers, are left in place.
 */
export const applyMicrovmSession = (
  request: CloudFrontRequest,
  session: MicrovmSessionRecord,
): CloudFrontRequest | CloudFrontResultResponse => {
  const origin = request.origin;
  if (!origin?.custom) return textResponse("502", "Bad Gateway", "Origin is not a custom origin");
  const host = microvmOriginHost(session.endpoint);
  if (!host) return textResponse("502", "Bad Gateway", "Session endpoint is invalid");
  const token = session.token.trim();
  if (!token) return textResponse("502", "Bad Gateway", "Session token is missing");
  const port = proxyPort(session.port);
  if (!port) return textResponse("502", "Bad Gateway", "Session port is invalid");

  origin.custom.domainName = host;
  origin.custom.protocol = "https";
  origin.custom.port = 443;
  request.headers["host"] = [{ key: "Host", value: host }];
  request.headers[MicrovmProxyHeader.auth] = [{ key: "X-aws-proxy-auth", value: token }];
  request.headers[MicrovmProxyHeader.port] = [{ key: "X-aws-proxy-port", value: port }];
  return request;
};

/** Origin-request decision: look up the viewer host and inject the session, or refuse. */
export const routeMicrovmOriginRequest = async (
  event: CloudFrontRequestEvent,
  lookup: MicrovmSessionLookup,
  nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): Promise<CloudFrontRequestResult> => {
  const record = event.Records[0];
  if (!record) return textResponse("400", "Bad Request", "Missing CloudFront record");
  if (record.cf.config.eventType !== "origin-request") return record.cf.request;

  const hostname = headerValue(record.cf.request.headers, MicrovmProxyHeader.viewerHost);
  const viewerHost = normalizeViewerHost(hostname);
  if (!viewerHost) return textResponse("400", "Bad Request", "Missing viewer host");

  const session = await lookup(viewerHost);
  if (!session) return textResponse("404", "Not Found", "No edit session");
  if (session.expiresAt !== undefined && session.expiresAt <= nowSeconds()) {
    return textResponse("401", "Unauthorized", "Edit session token expired");
  }
  return applyMicrovmSession(record.cf.request, session);
};
