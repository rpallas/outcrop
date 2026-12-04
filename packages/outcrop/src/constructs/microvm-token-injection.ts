import { Duration } from "aws-cdk-lib";
import {
  AllowedMethods,
  CachePolicy,
  type BehaviorOptions,
  Function,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  KeyValueStore,
  OriginProtocolPolicy,
  OriginRequestPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { Grant, type IGrantable } from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import { PlatformStack } from "../core/platform-stack";
import { kebab } from "../util/kebab";
import { microvmRouterSource } from "./microvm-router-code";

export {
  DEFAULT_MICROVM_PROXY_PORT,
  EDIT_SESSION_READY_STREAK,
  EDIT_SESSION_WAIT_MARKER,
  EDIT_SESSION_WAIT_MS,
  MICROVM_ROUTE_KEY_SUFFIX,
  MICROVM_TOKEN_KEY_SUFFIX,
  MicrovmProxyHeader,
  microvmOriginHost,
  microvmRouteKey,
  microvmRouteValue,
  microvmTokenKey,
  normalizeViewerHost,
} from "./microvm-session";

const PLACEHOLDER_ORIGIN = "microvm-placeholder.example.com";

export interface PlatformMicrovmTokenInjectionProps {
  /** Short name; defaults to a kebab-cased construct id. */
  readonly name?: string;
  /**
   * Hostname of the placeholder custom origin. The viewer-request function
   * replaces it with the session endpoint on every matched request.
   * Default `microvm-placeholder.example.com`.
   */
  readonly placeholderOrigin?: string;
}

/**
 * CloudFront behaviour that injects a MicroVM proxy token for `<slug>.edit.<base>`.
 *
 * One viewer-request CloudFront Function reads a CloudFront KeyValueStore and
 * selects the MicroVM with `updateRequestOrigin`. The store holds two keys per
 * viewer host: `<host>#route` is the address, port and expiry, and `<host>#token`
 * is the raw proxy token. Splitting them keeps a long token inside the 1 KB
 * value limit. The store has no TTL, so the caller deletes both keys when
 * the session ends.
 *
 * A missing or expired key returns a small waiting page. The function cannot
 * tell a key that has not reached this edge yet from a session that does not
 * exist, so the page retries for 90 seconds and then gives up. It loads the
 * app only after several responses in a row succeed, because a new key does
 * not become visible to every request at the same moment.
 *
 * `grantSessionWrite` lets the caller put and delete those keys. The
 * function deletes any client-supplied `X-aws-proxy-auth` or `X-aws-proxy-port`
 * before setting the values from the store.
 */
export class PlatformMicrovmTokenInjection extends Construct {
  readonly shortName: string;
  /** Session routes. There is no expiry in the store; delete the keys when the session ends. */
  readonly store: KeyValueStore;
  /** Viewer-request function. Selects the MicroVM and injects the proxy token. */
  readonly router: Function;
  readonly placeholderOrigin: string;

  constructor(scope: Construct, id: string, props: PlatformMicrovmTokenInjectionProps = {}) {
    super(scope, id);
    const stack = PlatformStack.of(scope);
    const shortName = props.name ?? kebab(id);
    this.shortName = shortName;
    this.placeholderOrigin = props.placeholderOrigin ?? PLACEHOLDER_ORIGIN;

    this.store = new KeyValueStore(this, "Sessions", {
      keyValueStoreName: stack.naming.resource("cloudFrontName", shortName),
      comment: "Edit session routes. Delete the keys when a session ends; the store has no expiry.",
    });
    this.router = new Function(this, "Router", {
      functionName: stack.naming.resource("cloudFrontName", `${shortName}-router`),
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromInline(microvmRouterSource()),
      keyValueStore: this.store,
      comment: "Selects the MicroVM for an edit session and injects the proxy token.",
    });
  }

  /**
   * Default behaviour for a `PlatformDistribution`: caching disabled, every
   * viewer header except Host, all HTTP methods, and the viewer-request function.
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
      functionAssociations: [
        {
          function: this.router,
          eventType: FunctionEventType.VIEWER_REQUEST,
        },
      ],
    };
  }

  /**
   * Let the caller put and delete the two session keys. Write them as soon
   * as the MicroVM address and token exist, and delete them when the session
   * ends. `UpdateKeys` writes both keys with one etag.
   */
  grantSessionWrite(grantee: IGrantable): Grant {
    return Grant.addToPrincipal({
      grantee,
      actions: [
        "cloudfront-keyvaluestore:DescribeKeyValueStore",
        "cloudfront-keyvaluestore:PutKey",
        "cloudfront-keyvaluestore:DeleteKey",
        "cloudfront-keyvaluestore:UpdateKeys",
      ],
      resourceArns: [this.store.keyValueStoreArn],
    });
  }
}
