import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Stack } from "aws-cdk-lib";
import {
  Effect,
  type Grant,
  Grant as IamGrant,
  type IGrantable,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import { CfnMicrovmImage } from "aws-cdk-lib/aws-lambda";
import { LogGroup, type ILogGroup } from "aws-cdk-lib/aws-logs";
import { Asset } from "aws-cdk-lib/aws-s3-assets";
import { Construct } from "constructs";
import { PlatformStack } from "../core/platform-stack";
import { ResourceKind } from "../naming/resource-kind";
import { kebab } from "../util/kebab";

/**
 * CPU architecture values accepted by `AWS::Lambda::MicrovmImage` `CpuConfigurations`.
 * `ARM_64` is the Lambda MicroVM default.
 */
export type MicrovmArchitecture = "ARM_64" | "X86_64";

/**
 * Baseline memory sizes from the Lambda MicroVM sizing table.
 * vCPU scales with memory (2 GB = 1 vCPU).
 */
export const MICROVM_BASELINE_MEMORY_MIB = [512, 1024, 2048, 4096, 8192] as const;

export type MicrovmBaselineMemoryMiB = (typeof MICROVM_BASELINE_MEMORY_MIB)[number];

/** Hook switch values from the Lambda MicroVM API. The HTTP paths themselves are fixed. */
export const MICROVM_HOOK_STATE = {
  enabled: "ENABLED",
  disabled: "DISABLED",
} as const;

/**
 * HTTP paths Lambda calls. The CloudFormation hook properties are `ENABLED` or `DISABLED`;
 * the application listens on these paths on `hooks.port`.
 */
export const MICROVM_HOOK_PATH = {
  ready: "/aws/lambda-microvms/runtime/v1/ready",
  validate: "/aws/lambda-microvms/runtime/v1/validate",
  run: "/aws/lambda-microvms/runtime/v1/run",
  resume: "/aws/lambda-microvms/runtime/v1/resume",
  suspend: "/aws/lambda-microvms/runtime/v1/suspend",
  terminate: "/aws/lambda-microvms/runtime/v1/terminate",
} as const;

/** Name of the Lambda-managed Amazon Linux 2023 MicroVM base image. */
export const MANAGED_MICROVM_BASE_IMAGE_NAME = "al2023-1";

/** Id of the Lambda-managed public internet egress network connector. */
export const MANAGED_MICROVM_INTERNET_EGRESS_CONNECTOR = "INTERNET_EGRESS";

/**
 * Packages `next dev` tries to install on startup. They must already be in the
 * image: the install runs while Lambda is taking the snapshot and crashes the build.
 */
export const NEXT_MICROVM_BUILD_PACKAGES = [
  "typescript",
  "@types/node",
  "@types/react",
  "@types/react-dom",
] as const;

/**
 * Files omitted from the code asset so secrets on disk are not baked into the image.
 * `.env.example` is kept. Inject real values after launch.
 */
export const MICROVM_IMAGE_SECRET_EXCLUDES = [
  ".env",
  ".env.*",
  "!.env.example",
  "**/.env",
  "**/.env.*",
  "!**/.env.example",
  "**/*.pem",
  "**/id_rsa",
  "**/id_ed25519",
  "**/.aws/**",
] as const;

const SECRET_ENVIRONMENT_KEY = /secret|password|passwd|token|credential|private[-_]?key/i;

const RUNTIME_HOOKS = ["run", "resume", "suspend", "terminate"] as const;

export interface MicrovmRunGrant {
  /** `lambda:RunMicrovm`, `SuspendMicrovm`, `ResumeMicrovm`, `TerminateMicrovm`, `CreateMicrovmAuthToken`. */
  readonly run: Grant;
  /** `iam:PassRole` for {@link PlatformMicrovmImage.executionRole}. */
  readonly passRole: Grant;
}

export interface PlatformMicrovmImageProps {
  /**
   * Directory uploaded as the MicroVM code artifact. It must contain a `Dockerfile`
   * and the application template. Any change to an included file changes the asset
   * hash, so the next deploy builds a new image version.
   */
  readonly directory: string;
  /** Short name; defaults to a kebab-cased construct id. */
  readonly name?: string;
  /**
   * Managed base image ARN.
   * Default: `arn:${partition}:lambda:${region}:aws:microvm-image:al2023-1`.
   */
  readonly baseImageArn?: string;
  /**
   * Managed base image version. CloudFormation requires this even though the
   * CreateMicrovmImage API can omit it and take the latest version. Pin a version
   * whose `supportedCpuConfigurations` includes {@link PlatformMicrovmImageProps.architecture}.
   * List versions with `aws lambda-microvms list-managed-microvm-image-versions`.
   */
  readonly baseImageVersion: string;
  /** CPU architecture the image is built for. Default `ARM_64`. */
  readonly architecture?: MicrovmArchitecture;
  /**
   * Baseline memory in MiB. Default 2048 (2 GB / 1 vCPU). Peak is up to 4x, billed
   * separately. Allowed values: 512, 1024, 2048, 4096, 8192.
   */
  readonly minimumMemoryInMiB?: MicrovmBaselineMemoryMiB;
  /** Image description. Default mentions the service and environment. */
  readonly description?: string;
  /**
   * Lifecycle hooks. `run`, `resume`, `suspend` and `terminate` are `ENABLED` or
   * `DISABLED`. Any of those set to `ENABLED` also requires `microvmImageHooks.ready`
   * set to `ENABLED`, or CloudFormation rejects the image. When any hook is enabled,
   * `port` is required. The application serves {@link MICROVM_HOOK_PATH} on that port.
   */
  readonly hooks?: CfnMicrovmImage.HooksProperty;
  /**
   * Environment variables baked in at image build. Keys that look like secrets are
   * rejected. Do not bake secrets into the image; inject them after launch (for
   * example on `RunMicrovm`). Maximum 50.
   */
  readonly environmentVariables?: CfnMicrovmImage.EnvironmentVariableProperty[];
  /**
   * Extra Linux capabilities. The only value Lambda accepts is `ALL`. Default none.
   */
  readonly additionalOsCapabilities?: string[];
  /**
   * Egress connectors available while the image is built. Default is the managed
   * `INTERNET_EGRESS` connector so a Dockerfile can pull a public container base
   * image. Pass `[]` to clear it. A private VPC connector is a separate resource
   * and is not created here.
   */
  readonly egressNetworkConnectors?: string[];
  /** Customer managed key. When omitted, Lambda uses an AWS owned key. */
  readonly kmsKeyIdentifier?: string;
  /** Turn MicroVM logging off. Default is a CloudWatch log group. */
  readonly disableLogging?: boolean;
  /** Extra asset exclude globs, appended to {@link MICROVM_IMAGE_SECRET_EXCLUDES}. */
  readonly exclude?: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const dependencyMap = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const hookEnabled = (value: string | undefined): boolean =>
  value !== undefined && value !== MICROVM_HOOK_STATE.disabled;

const isBaselineMemory = (value: number): value is MicrovmBaselineMemoryMiB =>
  (MICROVM_BASELINE_MEMORY_MIB as readonly number[]).includes(value);

/** ARN of the Lambda-managed `al2023-1` base image in this partition and region. */
export const managedMicrovmBaseImageArn = (partition: string, region: string): string =>
  `arn:${partition}:lambda:${region}:aws:microvm-image:${MANAGED_MICROVM_BASE_IMAGE_NAME}`;

/** ARN of the Lambda-managed public internet egress connector in this partition and region. */
export const managedMicrovmInternetEgressConnectorArn = (
  partition: string,
  region: string,
): string =>
  `arn:${partition}:lambda:${region}:aws:network-connector:aws-network-connector:${MANAGED_MICROVM_INTERNET_EGRESS_CONNECTOR}`;

const assertImageDirectory = (directory: string): void => {
  if (!existsSync(directory)) {
    throw new Error(`MicroVM image directory does not exist: ${directory}`);
  }
  if (!existsSync(path.join(directory, "Dockerfile"))) {
    throw new Error(
      `MicroVM image directory must contain a Dockerfile (the build context Lambda runs): ${directory}`,
    );
  }
};

/**
 * A Next.js image has to declare typescript and the `@types` packages next dev
 * would otherwise install while the snapshot is taken.
 */
const assertNextBuildPackages = (directory: string): void => {
  const packagePath = path.join(directory, "package.json");
  if (!existsSync(packagePath)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packagePath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`MicroVM image package.json is not valid JSON (${packagePath}): ${detail}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`MicroVM image package.json must be an object: ${packagePath}`);
  }
  const declared = {
    ...dependencyMap(parsed["dependencies"]),
    ...dependencyMap(parsed["devDependencies"]),
    ...dependencyMap(parsed["optionalDependencies"]),
  };
  if (declared["next"] === undefined) return;
  const missing = NEXT_MICROVM_BUILD_PACKAGES.filter((name) => declared[name] === undefined);
  if (missing.length === 0) return;
  throw new Error(
    `A Next.js MicroVM image must include ${missing.join(", ")} at build time. next dev crashes if it tries to install them while the snapshot is taken. The Dockerfile must install them (including devDependencies) before the process that is snapshotted starts.`,
  );
};

const assertNoBakedSecrets = (
  variables: readonly CfnMicrovmImage.EnvironmentVariableProperty[],
): void => {
  if (variables.length > 50) {
    throw new Error("MicroVM image environment variables are limited to 50.");
  }
  const secret = variables.find((variable) => SECRET_ENVIRONMENT_KEY.test(variable.key));
  if (!secret) return;
  throw new Error(
    `Environment variable "${secret.key}" looks like a secret. Do not bake secrets into the MicroVM image; inject them after launch.`,
  );
};

const assertCapabilities = (capabilities: readonly string[]): void => {
  const rejected = capabilities.find((capability) => capability !== "ALL");
  if (!rejected) return;
  throw new Error(
    `additionalOsCapabilities value "${rejected}" is not supported. The only value Lambda accepts is ALL.`,
  );
};

const assertHooks = (hooks: CfnMicrovmImage.HooksProperty | undefined): void => {
  if (!hooks) return;
  const runtime = hooks.microvmHooks;
  const runtimeEnabled =
    runtime !== undefined &&
    !("resolve" in runtime) &&
    RUNTIME_HOOKS.some((name) => hookEnabled(runtime[name]));
  const imageHooks = hooks.microvmImageHooks;
  const readyEnabled =
    imageHooks !== undefined && !("resolve" in imageHooks) && hookEnabled(imageHooks.ready);
  if (runtimeEnabled && !readyEnabled) {
    throw new Error(
      "A run, resume, suspend, or terminate hook requires the ready hook (ENABLED; the application serves /aws/lambda-microvms/runtime/v1/ready). CloudFormation rejects the image without it.",
    );
  }
  const imageHookEnabled =
    imageHooks !== undefined &&
    !("resolve" in imageHooks) &&
    (hookEnabled(imageHooks.ready) || hookEnabled(imageHooks.validate));
  if ((runtimeEnabled || imageHookEnabled) && hooks.port === undefined) {
    throw new Error(
      "MicroVM lifecycle hooks require hooks.port, the port the application listens on for hook requests.",
    );
  }
};

/**
 * Lambda MicroVM image: a build role, the role each MicroVM assumes, and a
 * `Dockerfile` plus template uploaded as a CDK asset.
 *
 * The image build is asynchronous. Creating or updating `AWS::Lambda::MicrovmImage`
 * returns while the image is still `CREATING` or `UPDATING`. This construct does not
 * wait. After deploy, poll `GetMicrovmImage` with {@link PlatformMicrovmImage.imageArn}
 * until `State` is `CREATED` or `UPDATED`, or a `*_FAILED` state. Stack completion is
 * not evidence the snapshot succeeded.
 *
 * Running MicroVMs are not CloudFormation resources. Launch, suspend, resume and
 * terminate them with the Lambda MicroVM APIs, using {@link PlatformMicrovmImage.grantRun}.
 * That leaves the Lambda-first model unchanged: the stack owns the image, not a VM.
 */
export class PlatformMicrovmImage extends Construct {
  readonly shortName: string;
  /** Physical image name (also the CloudFormation `Name`, which forces replacement). */
  readonly imageName: string;
  /** Role Lambda assumes while it builds the image. It can read the code asset. */
  readonly buildRole: Role;
  /** Role a MicroVM launched from this image assumes. Pass it to `RunMicrovm`. */
  readonly executionRole: Role;
  /** Code asset. Its hash changes when the Dockerfile or template changes. */
  readonly asset: Asset;
  /** Present unless `disableLogging` is set. */
  readonly logGroup: ILogGroup | undefined;
  /** L1 image resource. */
  readonly image: CfnMicrovmImage;

  /** Image ARN. `Ref` on the L1 resource returns the same value. */
  get imageArn(): string {
    return this.image.attrImageArn;
  }

  constructor(scope: Construct, id: string, props: PlatformMicrovmImageProps) {
    const stack = PlatformStack.of(scope);
    const directory = props.directory;
    assertImageDirectory(directory);
    assertNextBuildPackages(directory);
    const environmentVariables = props.environmentVariables ?? [];
    assertNoBakedSecrets(environmentVariables);
    const capabilities = props.additionalOsCapabilities ?? [];
    assertCapabilities(capabilities);
    assertHooks(props.hooks);
    const memory = props.minimumMemoryInMiB ?? 2048;
    if (!isBaselineMemory(memory)) {
      throw new Error(
        `minimumMemoryInMiB must be one of ${MICROVM_BASELINE_MEMORY_MIB.join(", ")}.`,
      );
    }

    super(scope, id);

    const shortName = props.name ?? kebab(id);
    const imageName = stack.naming.resource(ResourceKind.MicrovmImage, shortName);
    const architecture = props.architecture ?? "ARM_64";
    const baseImageArn =
      props.baseImageArn ?? managedMicrovmBaseImageArn(Stack.of(this).partition, stack.region);
    const egress = props.egressNetworkConnectors ?? [
      managedMicrovmInternetEgressConnectorArn(Stack.of(this).partition, stack.region),
    ];

    const asset = new Asset(this, "Code", {
      path: directory,
      exclude: [...MICROVM_IMAGE_SECRET_EXCLUDES, ...(props.exclude ?? [])],
    });

    const buildRole = new Role(this, "BuildRole", {
      roleName: stack.naming.resource(ResourceKind.IamRole, `${shortName}-build`),
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      description: `Builds MicroVM image ${imageName}`,
    });
    asset.grantRead(buildRole);

    const executionRole = new Role(this, "ExecutionRole", {
      roleName: stack.naming.resource(ResourceKind.IamRole, `${shortName}-run`),
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      description: `Assumed by MicroVMs launched from ${imageName}`,
    });

    let logGroup: LogGroup | undefined;
    if (props.disableLogging !== true) {
      logGroup = new LogGroup(this, "LogGroup", {
        logGroupName: stack.naming.resource(
          ResourceKind.LogGroup,
          `/aws/lambda-microvms/${imageName}`,
          { bare: true },
        ),
        retention: stack.logRetention,
        removalPolicy: stack.removalPolicy,
      });
      const logging = new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
      });
      buildRole.addToPolicy(logging);
      executionRole.addToPolicy(logging);
    }

    const image = new CfnMicrovmImage(this, "Resource", {
      name: imageName,
      description: props.description ?? `${stack.config.service} MicroVM image (${stack.envName})`,
      baseImageArn,
      baseImageVersion: props.baseImageVersion,
      buildRoleArn: buildRole.roleArn,
      codeArtifact: { uri: asset.s3ObjectUrl },
      cpuConfigurations: [{ architecture }],
      additionalOsCapabilities: [...capabilities],
      egressNetworkConnectors: egress,
      environmentVariables: [...environmentVariables],
      hooks: props.hooks ?? {},
      logging:
        logGroup === undefined
          ? { disabled: true }
          : { cloudWatch: { logGroup: logGroup.logGroupName } },
      resources: [{ minimumMemoryInMiB: memory }],
      ...(props.kmsKeyIdentifier ? { kmsKeyIdentifier: props.kmsKeyIdentifier } : {}),
    });
    image.applyRemovalPolicy(stack.removalPolicy);

    this.shortName = shortName;
    this.imageName = imageName;
    this.buildRole = buildRole;
    this.executionRole = executionRole;
    this.asset = asset;
    this.logGroup = logGroup;
    this.image = image;
  }

  /**
   * Allow `grantee` to run, suspend, resume and terminate MicroVMs from this image,
   * to create an auth token, and to pass {@link PlatformMicrovmImage.executionRole}
   * to Lambda. Does not include `lambda:GetMicrovmImage`; the deploying principal
   * polls that API itself.
   */
  grantRun(grantee: IGrantable): MicrovmRunGrant {
    const run = IamGrant.addToPrincipal({
      grantee,
      actions: [
        "lambda:RunMicrovm",
        "lambda:SuspendMicrovm",
        "lambda:ResumeMicrovm",
        "lambda:TerminateMicrovm",
        "lambda:CreateMicrovmAuthToken",
      ],
      resourceArns: [this.imageArn],
    });
    const passRole = IamGrant.addToPrincipal({
      grantee,
      actions: ["iam:PassRole"],
      resourceArns: [this.executionRole.roleArn],
      conditions: {
        StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" },
      },
    });
    return { run, passRole };
  }
}
