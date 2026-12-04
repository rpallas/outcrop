import { Match, Template } from "aws-cdk-lib/assertions";
import { Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { PlatformDistribution } from "../src/constructs/distribution";
import { microvmRouterSource } from "../src/constructs/microvm-router-code";
import {
  EDIT_SESSION_WAIT_MARKER,
  microvmRouteKey,
  microvmRouteValue,
  microvmTokenKey,
  normalizeViewerHost,
  PlatformMicrovmTokenInjection,
} from "../src/constructs/microvm-token-injection";
import { PlatformStack } from "../src/core/platform-stack";
import { testApp } from "./fixtures";

interface FunctionHeader {
  value: string;
}

interface FunctionRequest {
  headers: Record<string, FunctionHeader | undefined>;
  uri: string;
  method: string;
}

interface OriginUpdate {
  domainName: string;
  hostHeader?: string;
  customHeaders?: Record<string, string>;
}

interface FunctionResult {
  statusCode?: number;
  body?: string;
  headers?: Record<string, FunctionHeader>;
}

const loadRouter = async (
  values: Record<string, string>,
): Promise<{
  handler: (event: { request: FunctionRequest }) => Promise<FunctionRequest | FunctionResult>;
  origins: OriginUpdate[];
}> => {
  const origins: OriginUpdate[] = [];
  const cf = {
    kvs: () => ({
      get: (key: string): Promise<string> => {
        const value = values[key];
        if (value === undefined) return Promise.reject(new Error("missing"));
        return Promise.resolve(value);
      },
    }),
    updateRequestOrigin: (update: OriginUpdate): void => {
      origins.push(update);
    },
  };
  type RouterHandler = (event: {
    request: FunctionRequest;
  }) => Promise<FunctionRequest | FunctionResult>;
  type AsyncLoader = new (...args: string[]) => (standIn: typeof cf) => Promise<RouterHandler>;
  const AsyncFunction = Object.getPrototypeOf(async function () {
    await Promise.resolve();
  }).constructor as AsyncLoader;
  const load = new AsyncFunction(
    "cf",
    `${microvmRouterSource().replace("import cf from 'cloudfront';", "")}\nreturn handler;`,
  );
  return { handler: await load(cf), origins };
};

const request = (headers: Record<string, string> = {}): FunctionRequest => ({
  method: "GET",
  uri: "/",
  headers: {
    host: { value: "Slug.Edit.Example.com:443" },
    upgrade: { value: "websocket" },
    "x-aws-proxy-auth": { value: "spoofed" },
    "x-aws-proxy-port": { value: "1" },
    ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, { value }])),
  },
});

const isResponse = (result: FunctionRequest | FunctionResult): result is FunctionResult =>
  "statusCode" in result;

describe("MicroVM router function", () => {
  const host = "slug.edit.example.com";
  const route = microvmRouteValue({
    domain: "https://vm.example.com",
    expiresAt: 4_000_000_000,
  });

  it("normalises the viewer host used as the key", () => {
    expect(normalizeViewerHost("Slug.Edit.Example.com:443")).toBe(host);
    expect(normalizeViewerHost("..example.com")).toBeUndefined();
    expect(microvmRouteKey("Slug.Edit.Example.com:443")).toBe(`${host}#route`);
    expect(microvmTokenKey(host)).toBe(`${host}#token`);
  });

  it("selects the origin from the route key and the token from the second key", async () => {
    const router = await loadRouter({
      [microvmRouteKey(host)]: JSON.stringify({
        domain: "https://vm.example.com",
        port: "3000",
        expiresAt: 4_000_000_000,
        token: "ignored-route-token",
      }),
      [microvmTokenKey(host)]: "stored-token",
    });
    const result = await router.handler({ request: request() });
    if (isResponse(result)) throw new Error("expected the request to continue");
    expect(router.origins).toEqual([
      {
        domainName: "vm.example.com",
        hostHeader: "vm.example.com",
        customHeaders: {
          "x-aws-proxy-auth": "stored-token",
          "x-aws-proxy-port": "3000",
        },
      },
    ]);
    expect(result.headers["x-aws-proxy-auth"]).toBeUndefined();
    expect(result.headers["x-aws-proxy-port"]).toBeUndefined();
    expect(result.headers["upgrade"]?.value).toBe("websocket");
    expect(route).not.toContain("stored-token");
  });

  it("returns the waiting page when a key is missing or the route has expired", async () => {
    const missing = await loadRouter({});
    const missingResult = await missing.handler({ request: request() });
    if (!isResponse(missingResult)) throw new Error("expected a response");
    expect(missingResult.statusCode).toBe(200);
    expect(missingResult.body).toContain(EDIT_SESSION_WAIT_MARKER);
    expect(missingResult.body).toContain("90000");
    expect(missingResult.body).not.toContain("spoofed");
    expect(missing.origins).toEqual([]);

    const expired = await loadRouter({
      [microvmRouteKey(host)]: microvmRouteValue({
        domain: "vm.example.com",
        expiresAt: 10,
      }),
      [microvmTokenKey(host)]: "stored-token",
    });
    const expiredResult = await expired.handler({ request: request() });
    if (!isResponse(expiredResult)) throw new Error("expected a response");
    expect(expiredResult.statusCode).toBe(200);
    expect(expiredResult.body).toContain(EDIT_SESSION_WAIT_MARKER);
    expect(expiredResult.body).not.toContain("stored-token");
  });

  it("refuses an invalid route without using a client-supplied proxy header", async () => {
    const router = await loadRouter({
      [microvmRouteKey(host)]: JSON.stringify({
        domain: "https://vm.example.com/app",
        expiresAt: 4_000_000_000,
      }),
      [microvmTokenKey(host)]: "stored-token",
    });
    const result = await router.handler({ request: request() });
    if (!isResponse(result)) throw new Error("expected a response");
    expect(result.statusCode).toBe(502);
    expect(result.body).not.toContain("stored-token");
    expect(result.body).not.toContain("spoofed");
    expect(router.origins).toEqual([]);
  });
});

describe("PlatformMicrovmTokenInjection", () => {
  it("publishes one function, a key value store, and no Lambda@Edge", () => {
    const app = testApp();
    const stack = new PlatformStack(app, "Service");
    const injection = new PlatformMicrovmTokenInjection(stack, "EditSessions");
    const role = new Role(stack, "Dashboard", {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    });
    injection.grantSessionWrite(role);
    new PlatformDistribution(stack, "Edit", {
      defaultBehavior: injection.defaultBehavior(),
      domain: "*.edit.dev.example.com",
      accessLogs: false,
    });

    const assembly = app.synth();
    const template = Template.fromJSON(
      assembly.getStackByName(stack.stackName).template as Record<string, unknown>,
    );
    template.hasResourceProperties("AWS::CloudFront::KeyValueStore", {
      Name: "orders-edit-sessions",
    });
    template.hasResourceProperties("AWS::CloudFront::Function", {
      Name: "orders-edit-sessions-router",
      FunctionConfig: Match.objectLike({
        Runtime: "cloudfront-js-2.0",
        KeyValueStoreAssociations: Match.anyValue(),
      }),
    });
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        Aliases: ["*.edit.dev.example.com"],
        DefaultCacheBehavior: Match.objectLike({
          CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
          OriginRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac",
          ViewerProtocolPolicy: "redirect-to-https",
          AllowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"],
          FunctionAssociations: [Match.objectLike({ EventType: "viewer-request" })],
          LambdaFunctionAssociations: Match.absent(),
        }),
        Origins: [
          Match.objectLike({
            DomainName: "microvm-placeholder.example.com",
            CustomOriginConfig: Match.objectLike({ OriginProtocolPolicy: "https-only" }),
          }),
        ],
      }),
    });
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: [
              "cloudfront-keyvaluestore:DescribeKeyValueStore",
              "cloudfront-keyvaluestore:PutKey",
              "cloudfront-keyvaluestore:DeleteKey",
              "cloudfront-keyvaluestore:UpdateKeys",
            ],
          }),
        ]),
      },
    });
    expect(template.findResources("AWS::DynamoDB::GlobalTable")).toEqual({});
    expect(template.findResources("AWS::Lambda::Function")).toEqual({});

    const synthesized = JSON.stringify(assembly.getStackByName(stack.stackName).template);
    expect(synthesized).not.toContain("edgelambda.amazonaws.com");
    expect(synthesized).toContain("updateRequestOrigin");
    expect(synthesized).toContain("#route");
    expect(synthesized).toContain("#token");
  });
});
