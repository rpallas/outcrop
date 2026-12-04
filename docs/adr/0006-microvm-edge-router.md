# ADR 0006: MicroVM edit routes use a CloudFront Function

Status: accepted

## Context

`PlatformMicrovmTokenInjection` in 1.2.0 used two Lambda@Edge functions and a DynamoDB table. Each file of an edit session invoked both functions, and those invocations count against the Lambda concurrency quota of the region nearest the viewer. A small page already reached a quota of 10.

A CloudFront Function can change the origin with `updateRequestOrigin`, and it can read a KeyValueStore. It does not count against the Lambda concurrency quota. A viewer-request function still sees the viewer `Host`, so the function that copied the host is unnecessary. The hot-reload socket was measured through that function with the same origin request policy the Lambda path uses.

The KeyValueStore value limit is 1 KB. A proxy token is most of that, so the token cannot share a value with the address and expiry.

## Decision

- One viewer-request CloudFront Function selects the MicroVM and sets the proxy headers. The construct creates no Lambda@Edge functions and no session table.
- The store has two keys per viewer host: `<host>#route` for the address, port and expiry, and `<host>#token` for the raw token.
- A missing or expired key returns a waiting page that retries for 90 seconds. The function cannot distinguish propagation delay from a session that does not exist.
- `table`, `viewerFunction` and `originFunction` are removed. `store` and `router` replace them. `grantSessionWrite` grants key-value writes instead of DynamoDB writes.

## Consequences

- This is a breaking change and takes the fixed package group to 2.0.0. Callers deploy the new store and stop writing the DynamoDB row.
- The store has no TTL. A session that ends without deleting its keys stays routable until something deletes them.
- A new key takes about 30 seconds to reach an edge. Callers write the keys as soon as the MicroVM address exists so that delay overlaps startup.
