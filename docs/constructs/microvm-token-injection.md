# PlatformMicrovmTokenInjection

CloudFront behaviour that sends `<slug>.edit.<base>` to that product's MicroVM and adds the proxy token the browser cannot set.

Lambda@Edge origin-request reads a DynamoDB row for the viewer host, selects that MicroVM endpoint as the origin, and sets `X-aws-proxy-auth` and `X-aws-proxy-port` (default `3000`). `ed-wti.2` measured this shape: origin request policy `AllViewerExceptHostHeader`, cache policy `CachingDisabled`, about 52 ms added on a warm GET, hot reload in about a second.

## Why DynamoDB

Each product has its own MicroVM endpoint, so the function has to change the origin. A CloudFront Function cannot change the origin, and a KeyValueStore is only read by a Function, so that pair does not fit. Lambda@Edge origin-request can call DynamoDB. A consistent `GetItem` shows a token refresh on the next request. The table lives in the stack region. The dashboard writes it with `grantSessionWrite`.

Lambda@Edge has no environment variables and runs in `us-east-1` on x86_64, so this does not use `PlatformFunction`. The table name and region are concrete platform names and are written into the deployment package at synth. Bootstrap `us-east-1` before deploying.

`AllViewerExceptHostHeader` replaces the viewer `Host` with the origin domain before origin-request. A small viewer-request function copies the viewer host to `X-Viewer-Host` first, overwriting any client-supplied value. The viewer bundle does not include the AWS SDK, so it stays under the 1 MB viewer-request limit.

## Session item

Partition key `hostname`: the viewer host, lowercase, no port, no trailing dot (`normalizeViewerHost`).

| Attribute   | Type | Purpose                                                                 |
| ----------- | ---- | ----------------------------------------------------------------------- |
| `hostname`  | S    | Partition key                                                           |
| `endpoint`  | S    | MicroVM proxy hostname, or an `https://` URL with that host and no path |
| `token`     | S    | `X-aws-proxy-auth`                                                      |
| `port`      | S    | `X-aws-proxy-port`. Omit for `3000`                                     |
| `expiresAt` | N    | Unix seconds. TTL, and the function refuses the row at this time        |

The construct does not mint tokens. Put or update the row before the viewer connects, and write a new `token` and `expiresAt` before the 60-minute proxy token expires. Delete the row when the session ends. There is no in-memory cache, so the next request sees the write.

A missing row is a 404. An expired row is a 401. The placeholder origin is not called in either case. WebSocket `Upgrade` and `Connection` headers are left as the viewer sent them. The behaviour allows every HTTP method so the dev server's routes work, and caching is disabled so the hot-reload socket is not cached.

## Example

```ts
const sessions = new PlatformMicrovmTokenInjection(this, "EditSessions");
sessions.grantSessionWrite(dashboardRole);

new PlatformDistribution(this, "Edit", {
  defaultBehavior: sessions.defaultBehavior(),
  // domainPattern strips "*", so pass the wildcard hostname directly.
  domain: "*.edit.example.com",
});
```

Running MicroVMs are not CloudFormation resources. This construct only builds the distribution behaviour and the lookup table.
