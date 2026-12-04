---
"@rpallas/outcrop": major
---

PlatformMicrovmTokenInjection routes an edit session with one CloudFront Function and a KeyValueStore instead of Lambda@Edge and DynamoDB. The route is two keys, `<host>#route` and `<host>#token`. `table`, `viewerFunction` and `originFunction` are removed; `store`, `router` and a key-value `grantSessionWrite` replace them. See ADR 0006.
