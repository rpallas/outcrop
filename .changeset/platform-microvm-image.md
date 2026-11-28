---
"@rpallas/outcrop": minor
---

Add PlatformMicrovmImage, wrapping CfnMicrovmImage with a build role, an execution role, a code asset, ARM64 defaults and grantRun. Raise the aws-cdk-lib peer dependency minimum from ^2.200.0 to ^2.276.0, the first release that includes CfnMicrovmImage. The image build stays asynchronous: callers poll GetMicrovmImage, and running MicroVMs stay outside CloudFormation.
