# @rpallas/outcrop

## 2.0.0

### Major Changes

- [#12](https://github.com/rpallas/outcrop/pull/12) [`a63d022`](https://github.com/rpallas/outcrop/commit/a63d0225c5555729026ff8fc844066a5a5f70533) Thanks [@rpallas](https://github.com/rpallas)! - PlatformMicrovmTokenInjection routes an edit session with one CloudFront Function and a KeyValueStore instead of Lambda@Edge and DynamoDB. The route is two keys, `<host>#route` and `<host>#token`. `table`, `viewerFunction` and `originFunction` are removed; `store`, `router` and a key-value `grantSessionWrite` replace them. See ADR 0006.

## 1.2.0

### Minor Changes

- [#10](https://github.com/rpallas/outcrop/pull/10) [`8ae4877`](https://github.com/rpallas/outcrop/commit/8ae48774b77b1da6eac3b8f59a99222afaae6bc2) Thanks [@rpallas](https://github.com/rpallas)! - Add PlatformMicrovmTokenInjection, a Lambda@Edge origin-request behaviour that looks up a MicroVM endpoint and token in DynamoDB and sets the proxy headers CloudFront needs for an edit preview.

- [#10](https://github.com/rpallas/outcrop/pull/10) [`8ae4877`](https://github.com/rpallas/outcrop/commit/8ae48774b77b1da6eac3b8f59a99222afaae6bc2) Thanks [@rpallas](https://github.com/rpallas)! - Add PlatformMicrovmImage, wrapping CfnMicrovmImage with a build role, an execution role, a code asset, ARM64 defaults and grantRun. Raise the aws-cdk-lib peer dependency minimum from ^2.200.0 to ^2.276.0, the first release that includes CfnMicrovmImage. The image build stays asynchronous: callers poll GetMicrovmImage, and running MicroVMs stay outside CloudFormation.

## 1.1.0

No changes in this release.

## 1.0.3

No changes in this release.

## 1.0.2

No changes in this release.

## 1.0.1

No changes in this release.

## 1.0.0

### Major Changes

- [`53a1fe9`](https://github.com/rpallas/outcrop/commit/53a1fe9ea47fdc685166ee7bff4421e5f399a496) Thanks [@rpallas](https://github.com/rpallas)! - First stable release. The public API of every package, the SSM parameter contract (`/platform/...`), the preview model and the reusable workflow inputs are now covered by semantic versioning; breaking changes to any of them require a major version and an ADR.
  
  Added in this release: `PlatformStream` (Kinesis Data Streams), `PlatformDeliveryStream` (Amazon Data Firehose) and `PlatformPythonFunction`, shared `createFunctionAlarms`/`functionDashboardWidgets` helpers, a VitePress documentation site with the TypeDoc API reference, a threat model and SCP compatibility notes, gitleaks in `service-checks`, and fork protection in `service-preview-deploy`.

### Minor Changes

- [`8104a7e`](https://github.com/rpallas/outcrop/commit/8104a7e81384bd75832d8d489fc2e5cbbad76bf4) Thanks [@rpallas](https://github.com/rpallas)! - Construct breadth: `PlatformTopic`, `PlatformEventBus`, `PlatformEventRule`, `PlatformSchedule` (EventBridge Scheduler), `PlatformStateMachine`, `PlatformDistribution`, `PlatformStaticSite`, `PlatformUserPool`, `PlatformKey`, `PlatformSecret`, `PlatformParameter`, `PlatformWebAcl`, `PlatformRestApi`, `PlatformWebSocketApi` and `PlatformEmailIdentity`, each with platform naming, removal policy, preview-aware defaults and `alarms.*()` helpers. `serviceDashboard(stack)` builds a CloudWatch dashboard from every platform construct in a stack; existing constructs gained `dashboardWidgets()`. `PlatformAlarmOptions`/`standardAlarm` are exported for custom alarm helpers.
