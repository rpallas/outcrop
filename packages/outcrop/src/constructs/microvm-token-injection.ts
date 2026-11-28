import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { Duration, Token } from "aws-cdk-lib";
import {
  AllowedMethods,
  CachePolicy,
  type BehaviorOptions,
  experimental,
  LambdaEdgeEventType,
  OriginProtocolPolicy,
  OriginRequestPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { AttributeType } from "aws-cdk-lib/aws-dynamodb";
import { type Grant, type IGrantable, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Architecture, Code, Runtime } from "aws-cdk-lib/aws-lambda";
import type * as Esbuild from "esbuild";
import { Construct } from "constructs";
import { PlatformStack } from "../core/platform-stack";
import { kebab } from "../util/kebab";
import { PlatformTable } from "./table";

export {
  DEFAULT_MICROVM_PROXY_PORT,
  MicrovmProxyHeader,
  MicrovmSessionAttribute,
  type MicrovmSessionRecord,
  normalizeViewerHost,
} from "./microvm-session";

const VIEWER_BUNDLE_LIMIT_BYTES = 1_000_000;
const PLACEHOLDER_ORIGIN = "microvm-placeholder.example.com";

export interface PlatformMicrovmTokenInjectionProps {
  /** Short name; defaults to a kebab-cased construct id. */
  readonly name?: string;
  /**
   * Hostname of the placeholder custom origin. The origin-request function
   * replaces it with the session endpoint on every matched request.
   * Default `microvm-placeholder.example.com`.
   */
  readonly placeholderOrigin?: string;
}

const handlerEntry = (name: string): string => {
  const typescript = path.join(__dirname, `${name}.ts`);
  if (existsSync(typescript)) return typescript;
  const javascript = path.join(__dirname, `${name}.js`);
  if (existsSync(javascript)) return javascript;
  throw new Error(`Missing Lambda@Edge handler ${name} next to the construct`);
};

const isEsbuild = (value: unknown): value is typeof Esbuild => {
  if (typeof value !== "object" || value === null) return false;
  return typeof (value as { buildSync?: unknown }).buildSync === "function";
};

const loadEsbuild = (): typeof Esbuild => {
  try {
    const loaded: unknown = createRequire(__filename)("esbuild");
    if (!isEsbuild(loaded)) throw new Error("esbuild.buildSync is missing");
    return loaded;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "esbuild could not be loaded";
    throw new Error(
      `PlatformMicrovmTokenInjection requires esbuild to bundle its Lambda@Edge handlers (${detail}). Install esbuild, the same bundler PlatformFunction uses.`,
    );
  }
};

/** Bundle a handler that ships inside this package. Lambda@Edge has no layers and no environment. */
const bundleHandler = (entry: string, files: Readonly<Record<string, string>> = {}): string => {
  const outdir = mkdtempSync(path.join(tmpdir(), "outcrop-microvm-edge-"));
  loadEsbuild().buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    outfile: path.join(outdir, "index.js"),
    minify: true,
    legalComments: "none",
    sourcemap: false,
    logLevel: "silent",
  });
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(path.join(outdir, name), contents);
  }
  return outdir;
};

const assertViewerBundleFits = (outdir: string): void => {
  const zipped = gzipSync(readFileSync(path.join(outdir, "index.js"))).length;
  if (zipped > VIEWER_BUNDLE_LIMIT_BYTES) {
    throw new Error(
      `Viewer-request Lambda@Edge bundle is ${zipped} bytes gzipped; CloudFront allows ${VIEWER_BUNDLE_LIMIT_BYTES}. Keep the AWS SDK out of the viewer handler.`,
    );
  }
};

/**
 * CloudFront behaviour that injects a MicroVM proxy token for `<slug>.edit.<base>`.
 *
 * The lookup store is a DynamoDB table in this stack's region. Lambda@Edge
 * origin-request can call DynamoDB, a consistent GetItem shows a token refresh
 * on the next request, and the dashboard gets `grantSessionWrite` for that
 * write. A CloudFront KeyValueStore is the wrong store: only a CloudFront
 * Function can read it, and a Function cannot change the origin. Each product
 * has its own MicroVM endpoint, so the function has to select the origin.
 *
 * Lambda@Edge has no environment variables, so the table name and region are
 * written into the deployment package. Both are concrete platform names. The
 * function does not fit `PlatformFunction` (ARM64, log groups, environment,
 * and a function that stays in the stack region).
 *
 * `AllViewerExceptHostHeader` strips the viewer Host before origin-request, so
 * a small viewer-request function copies it to `X-Viewer-Host`. The origin
 * function then sets `X-aws-proxy-auth` and `X-aws-proxy-port` and points the
 * custom origin at the session endpoint. WebSocket upgrade headers are forwarded
 * and left unchanged.
 */
export class PlatformMicrovmTokenInjection extends Construct {
  readonly shortName: string;
  /** Session lookup table. Partition key `hostname`. TTL attribute `expiresAt`. */
  readonly table: PlatformTable;
  /** Viewer-request function in us-east-1. Copies the viewer Host. */
  readonly viewerFunction: experimental.EdgeFunction;
  /** Origin-request function in us-east-1. Reads the table and injects the token. */
  readonly originFunction: experimental.EdgeFunction;
  readonly placeholderOrigin: string;

  constructor(scope: Construct, id: string, props: PlatformMicrovmTokenInjectionProps = {}) {
    super(scope, id);
    const stack = PlatformStack.of(scope);
    if (Token.isUnresolved(stack.region) || Token.isUnresolved(stack.account)) {
      throw new Error(
        "PlatformMicrovmTokenInjection needs an explicit account and region. The edge function bakes the session table name and region into its code because Lambda@Edge has no environment variables.",
      );
    }

    const shortName = props.name ?? kebab(id);
    this.shortName = shortName;
    this.placeholderOrigin = props.placeholderOrigin ?? PLACEHOLDER_ORIGIN;
    // TableV2.tableName is a CloudFormation reference. The physical name is a
    // concrete string, which is what the edge bundle and its IAM policy can use.
    const sessionTableName = stack.naming.resource("dynamoTable", shortName);

    this.table = new PlatformTable(this, "Sessions", {
      name: shortName,
      partitionKey: { name: "hostname", type: AttributeType.STRING },
      timeToLiveAttribute: "expiresAt",
    });

    const viewerDir = bundleHandler(handlerEntry("microvm-token-viewer"));
    assertViewerBundleFits(viewerDir);
    this.viewerFunction = new experimental.EdgeFunction(this, "ViewerHost", {
      functionName: stack.naming.resource("lambdaFunction", `${shortName}-viewer`),
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.X86_64,
      handler: "index.handler",
      code: Code.fromAsset(viewerDir),
      timeout: Duration.seconds(3),
      memorySize: 128,
      description: "Copies the viewer Host so MicroVM token injection can select a session.",
    });

    const originDir = bundleHandler(handlerEntry("microvm-token-origin"), {
      "session-config.json": JSON.stringify({
        tableName: sessionTableName,
        region: stack.region,
      }),
    });
    this.originFunction = new experimental.EdgeFunction(this, "OriginRequest", {
      functionName: stack.naming.resource("lambdaFunction", `${shortName}-origin`),
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.X86_64,
      handler: "index.handler",
      code: Code.fromAsset(originDir),
      timeout: Duration.seconds(10),
      memorySize: 256,
      description: "Looks up the MicroVM endpoint and injects the proxy token.",
    });

    // A grantReadData() policy would reference the table resource and cycle the
    // us-east-1 edge stack with this stack. The name, account and region are
    // concrete, so the ARN is a literal and the edge stack does not depend on
    // the table.
    this.originFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ["dynamodb:GetItem"],
        resources: [
          stack.formatArn({
            service: "dynamodb",
            resource: "table",
            resourceName: sessionTableName,
          }),
        ],
      }),
    );
  }

  /**
   * Default behaviour for a `PlatformDistribution`: caching disabled, every
   * viewer header except Host, all HTTP methods, and both edge functions.
   * Pass `domain: "*.edit.example.com"` on the distribution. `domainPattern`
   * strips `*` because each DNS label is sanitised.
   */
  defaultBehavior(): BehaviorOptions {
    return {
      origin: new HttpOrigin(this.placeholderOrigin, {
        protocolPolicy: OriginProtocolPolicy.HTTPS_ONLY,
        readTimeout: Duration.seconds(60),
        keepaliveTimeout: Duration.seconds(60),
      }),
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: AllowedMethods.ALLOW_ALL,
      cachePolicy: CachePolicy.CACHING_DISABLED,
      originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      edgeLambdas: [
        {
          functionVersion: this.viewerFunction.currentVersion,
          eventType: LambdaEdgeEventType.VIEWER_REQUEST,
        },
        {
          functionVersion: this.originFunction.currentVersion,
          eventType: LambdaEdgeEventType.ORIGIN_REQUEST,
        },
      ],
    };
  }

  /**
   * Let the dashboard put, update and delete session rows. Refresh `token` and
   * `expiresAt` before the 60-minute proxy token expires; the origin function
   * uses a consistent read and refuses a row whose `expiresAt` is in the past.
   */
  grantSessionWrite(grantee: IGrantable): Grant {
    return this.table.grantWriteData(grantee);
  }
}
