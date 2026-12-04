# PlatformMicrovmTokenInjection

CloudFront behaviour that sends `<slug>.edit.<base>` to that product's MicroVM and adds the proxy token the browser cannot set.

A viewer-request CloudFront Function reads a CloudFront KeyValueStore and selects the MicroVM with `updateRequestOrigin`. The origin request policy stays `AllViewerExceptHostHeader` and caching stays disabled, which is the shape measured for hot reload. The function runs on every request, including a dev server's hot-reload socket. There is no Lambda@Edge function.

## Keys

The store has no expiry and a 1 KB limit on each value. A measured proxy token was 836 characters, so the token is its own key and the address is another. The viewer host is normalised by `normalizeViewerHost`: lowercase, no port, no trailing dot.

| Key            | Value                                                                       |
| -------------- | --------------------------------------------------------------------------- |
| `<host>#route` | JSON from `microvmRouteValue`: `domain`, `port`, `expiresAt` (unix seconds) |
| `<host>#token` | The raw `X-aws-proxy-auth` value                                            |

`microvmRouteKey` and `microvmTokenKey` build those keys. The construct does not mint tokens. Write both as soon as the address and token exist, replace them before the token expires, and delete both when the session ends. A client-supplied `X-aws-proxy-auth` or `X-aws-proxy-port` is removed before the function sets the stored values.

A missing key and an expired `expiresAt` both return a waiting page. The function cannot tell a key that has not reached this edge yet from a session that does not exist. The page retries for 90 seconds, and it loads the app only after three responses in a row are no longer the waiting page. An invalid route is a 502 and does not call the placeholder origin.

`grantSessionWrite` allows `DescribeKeyValueStore`, `PutKey`, `DeleteKey` and `UpdateKeys` on the store. `UpdateKeys` writes both keys against one etag.

## Example

```ts
const sessions = new PlatformMicrovmTokenInjection(this, "EditSessions");
sessions.grantSessionWrite(sessionWriter);

new PlatformDistribution(this, "Edit", {
  defaultBehavior: sessions.defaultBehavior(),
  // domainPattern strips "*", so pass the wildcard hostname directly.
  domain: "*.edit.example.com",
});
```

Running MicroVMs are not CloudFormation resources. This construct only builds the distribution behaviour and the key value store.
