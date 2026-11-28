# PlatformMicrovmImage

Long-lived Lambda MicroVM image. Wraps `CfnMicrovmImage` (`AWS::Lambda::MicrovmImage`).

The stack owns the image, the build role, and the role each MicroVM assumes. A running MicroVM is not a CloudFormation resource. Launch, suspend, resume and terminate it with the Lambda MicroVM APIs after deploy. That keeps the Lambda-first model: CloudFormation still does not manage a running VM.

Requires `aws-cdk-lib` `^2.276.0`, the release that added `CfnMicrovmImage`.

## Asynchronous build

Creating or updating the image returns while the build is still running. The construct does not wait. `cdk deploy` finishing means the resource was accepted, not that the snapshot succeeded.

Poll `GetMicrovmImage` with the image ARN until `State` is `CREATED` or `UPDATED`, or a failed state (`CREATION_FAILED`, `UPDATE_FAILED`). Build logs go to the construct's log group. `grantRun` does not include `lambda:GetMicrovmImage`; the principal that polls needs that read itself.

A change to the Dockerfile or any other file in `directory` (other than the excluded secret files) changes the CDK asset hash, so the next deploy uploads a new artifact and CloudFormation updates the image.

## Defaults

- Code asset: the `directory`, which must contain a `Dockerfile` plus the application template
- Base image: `arn:${partition}:lambda:${region}:aws:microvm-image:al2023-1` (override `baseImageArn`)
- `baseImageVersion` is required. CloudFormation requires it. Pin a version that supports the architecture (`aws lambda-microvms list-managed-microvm-image-versions`)
- Architecture `ARM_64`
- Baseline memory 2048 MiB (2 GB / 1 vCPU). Allowed: 512, 1024, 2048, 4096, 8192
- Build role and execution role, both trusted by `lambda.amazonaws.com`. The build role can read the asset. Both roles can write the log group
- CloudWatch log group `/aws/lambda-microvms/<image name>` with the stack retention and removal policy
- Egress during the build: the managed `INTERNET_EGRESS` connector, so a Dockerfile can pull a public container base image. Pass `egressNetworkConnectors: []` to clear it. This construct does not create a VPC connector
- Names from `PlatformNaming`, stack removal policy, stack tags
- Asset excludes `.env` files, private keys and `.aws/` so those files are not uploaded. `.env.example` is kept

## Hooks

Hook properties are `ENABLED` or `DISABLED`. The paths are fixed; the application listens for them on `hooks.port`:

| Hook      | Path                                        |
| --------- | ------------------------------------------- |
| ready     | `/aws/lambda-microvms/runtime/v1/ready`     |
| validate  | `/aws/lambda-microvms/runtime/v1/validate`  |
| run       | `/aws/lambda-microvms/runtime/v1/run`       |
| resume    | `/aws/lambda-microvms/runtime/v1/resume`    |
| suspend   | `/aws/lambda-microvms/runtime/v1/suspend`   |
| terminate | `/aws/lambda-microvms/runtime/v1/terminate` |

A `run`, `resume`, `suspend` or `terminate` hook set to `ENABLED` requires the ready hook set to `ENABLED`. CloudFormation rejects the image without it. If any hook is enabled, set `hooks.port`.

## Next.js images

If `directory/package.json` depends on `next`, it must also depend on `typescript`, `@types/node`, `@types/react` and `@types/react-dom` (dependencies or devDependencies). `next dev` tries to install the missing ones when it starts. That install runs while Lambda is taking the snapshot and crashes the build.

The Dockerfile has to install those packages before the snapshotted process starts. If they are devDependencies, do not use `npm ci --omit=dev`.

## Secrets

Do not bake secrets into the image. The construct rejects environment variable keys that look like secrets (`SECRET`, `PASSWORD`, `TOKEN`, `CREDENTIAL`, `PRIVATE_KEY`). Inject them after launch, for example on `RunMicrovm`, not in `environmentVariables`.

## grantRun

`grantRun(grantee)` allows:

- `lambda:RunMicrovm`
- `lambda:SuspendMicrovm`
- `lambda:ResumeMicrovm`
- `lambda:TerminateMicrovm`
- `lambda:CreateMicrovmAuthToken`

on the image ARN, and `iam:PassRole` on the execution role when the role is passed to `lambda.amazonaws.com`. Add any application permissions to `executionRole` itself. Pass `executionRole.roleArn` as `executionRoleArn` when calling `RunMicrovm`.

## Example

```ts
const image = new PlatformMicrovmImage(this, "Preview", {
  directory: "images/next-preview",
  baseImageVersion: "4",
  hooks: {
    port: 3000,
    microvmImageHooks: { ready: "ENABLED" },
    microvmHooks: {
      run: "ENABLED",
      suspend: "ENABLED",
      resume: "ENABLED",
      terminate: "ENABLED",
    },
  },
});
image.grantRun(dashboardFn);
```

Container base images in the Dockerfile must match the architecture. The Lambda container base image is `public.ecr.aws/lambda/microvms:al2023-minimal`, which is separate from the managed MicroVM base image ARN above.
