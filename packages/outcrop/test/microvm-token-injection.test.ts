import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import type {
  CloudFrontRequest,
  CloudFrontRequestEvent,
  CloudFrontResultResponse,
} from "aws-lambda";
import { Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { PlatformDistribution } from "../src/constructs/distribution";
import {
  MicrovmProxyHeader,
  MicrovmSessionAttribute,
  normalizeViewerHost,
  PlatformMicrovmTokenInjection,
} from "../src/constructs/microvm-token-injection";
import {
  applyMicrovmSession,
  captureViewerHost,
  routeMicrovmOriginRequest,
} from "../src/constructs/microvm-session";
import { sessionFromAttributes } from "../src/constructs/microvm-token-origin";
import { PlatformStack } from "../src/core/platform-stack";
import { testApp } from "./fixtures";

const isResponse = (
  result: CloudFrontRequest | CloudFrontResultResponse | null | undefined,
): result is CloudFrontResultResponse =>
  result != null && "status" in result && !("clientIp" in result);

const customRequest = (headers: CloudFrontRequest["headers"] = {}): CloudFrontRequest => ({
  clientIp: "203.0.113.10",
  method: "GET",
  uri: "/",
  querystring: "",
  headers: {
    host: [{ key: "Host", value: "placeholder.example.com" }],
    upgrade: [{ key: "Upgrade", value: "websocket" }],
    connection: [{ key: "Connection", value: "Upgrade" }],
    ...headers,
  },
  origin: {
    custom: {
      domainName: "placeholder.example.com",
      port: 443,
      protocol: "https",
      path: "",
      sslProtocols: ["TLSv1.2"],
      readTimeout: 60,
      keepaliveTimeout: 60,
      customHeaders: {},
    },
  },
});

const originEvent = (request: CloudFrontRequest): CloudFrontRequestEvent => ({
  Records: [
    {
      cf: {
        config: {
          distributionDomainName: "d111111abcdef8.example.com",
          distributionId: "EDFDVBD6EXAMPLE",
          eventType: "origin-request",
          requestId: "request-1",
        },
        request,
      },
    },
  ],
});

const sessionRequest = (): CloudFrontRequest =>
  customRequest({
    [MicrovmProxyHeader.viewerHost]: [{ key: "X-Viewer-Host", value: "slug.edit.example.com" }],
  });

const findFiles = (dir: string, name: string): string[] => {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...findFiles(full, name));
    else if (entry === name) found.push(full);
  }
  return found;
};

describe("MicroVM session routing", () => {
  it("normalises the viewer host and overwrites a client-supplied lookup header", () => {
    expect(normalizeViewerHost("Slug.Edit.Example.com:443")).toBe("slug.edit.example.com");
    expect(normalizeViewerHost("slug.edit.example.com.")).toBe("slug.edit.example.com");
    expect(normalizeViewerHost("..example.com")).toBeUndefined();
    expect(normalizeViewerHost("https://slug.edit.example.com")).toBeUndefined();

    const request = captureViewerHost(
      customRequest({
        host: [{ key: "Host", value: "Slug.Edit.Example.com" }],
        [MicrovmProxyHeader.viewerHost]: [{ key: "X-Viewer-Host", value: "other.example.com" }],
      }),
    );
    expect(request.headers[MicrovmProxyHeader.viewerHost]?.[0]?.value).toBe(
      "slug.edit.example.com",
    );
  });

  it("rewrites a valid session and preserves upgrade headers", () => {
    const result = applyMicrovmSession(customRequest(), {
      endpoint: "https://vm.example.com",
      token: " proxy-token ",
    });
    if (isResponse(result)) throw new Error("expected a rewritten request");
    expect(result.origin?.custom?.domainName).toBe("vm.example.com");
    expect(result.origin?.custom?.port).toBe(443);
    expect(result.origin?.custom?.protocol).toBe("https");
    expect(result.headers["host"]?.[0]?.value).toBe("vm.example.com");
    expect(result.headers[MicrovmProxyHeader.auth]?.[0]?.value).toBe("proxy-token");
    expect(result.headers[MicrovmProxyHeader.port]?.[0]?.value).toBe("3000");
    expect(result.headers["upgrade"]?.[0]?.value).toBe("websocket");
    expect(result.headers["connection"]?.[0]?.value).toBe("Upgrade");
  });

  it("refuses a missing, expired or invalid session without calling the placeholder", async () => {
    const missingHost = await routeMicrovmOriginRequest(originEvent(customRequest()), () =>
      Promise.reject(new Error("lookup should not run")),
    );
    if (!isResponse(missingHost)) throw new Error("expected a response");
    expect(missingHost.status).toBe("400");

    const missing = await routeMicrovmOriginRequest(originEvent(sessionRequest()), () =>
      Promise.resolve(undefined),
    );
    if (!isResponse(missing)) throw new Error("expected a response");
    expect(missing.status).toBe("404");

    const expired = await routeMicrovmOriginRequest(
      originEvent(sessionRequest()),
      () => Promise.resolve({ endpoint: "vm.example.com", token: "proxy-token", expiresAt: 10 }),
      () => 10,
    );
    if (!isResponse(expired)) throw new Error("expected a response");
    expect(expired.status).toBe("401");
    expect(expired.body).not.toContain("proxy-token");

    const withPath = await routeMicrovmOriginRequest(originEvent(sessionRequest()), () =>
      Promise.resolve({
        endpoint: "https://vm.example.com/app",
        token: "proxy-token",
      }),
    );
    if (!isResponse(withPath)) throw new Error("expected a response");
    expect(withPath.status).toBe("502");
    expect(sessionRequest().origin?.custom?.domainName).toBe("placeholder.example.com");
  });

  it("reads the DynamoDB item attributes the dashboard writes", () => {
    expect(sessionFromAttributes(undefined)).toBeUndefined();
    expect(
      sessionFromAttributes({
        [MicrovmSessionAttribute.endpoint]: { S: "vm.example.com" },
        [MicrovmSessionAttribute.token]: { S: "proxy-token" },
        [MicrovmSessionAttribute.port]: { S: "3000" },
        [MicrovmSessionAttribute.expiresAt]: { N: "1730000000" },
      }),
    ).toEqual({
      endpoint: "vm.example.com",
      token: "proxy-token",
      port: "3000",
      expiresAt: 1_730_000_000,
    });
    expect(
      sessionFromAttributes({
        [MicrovmSessionAttribute.endpoint]: { S: "vm.example.com" },
      }),
    ).toBeUndefined();
  });
});

describe("PlatformMicrovmTokenInjection", () => {
  it("creates a session table, us-east-1 edge functions and a CloudFront behaviour", () => {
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
    template.hasResourceProperties("AWS::DynamoDB::GlobalTable", {
      TableName: "orders-edit-sessions",
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
      KeySchema: [{ AttributeName: "hostname", KeyType: "HASH" }],
    });
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith([
              "dynamodb:PutItem",
              "dynamodb:UpdateItem",
              "dynamodb:DeleteItem",
            ]),
          }),
        ]),
      },
    });
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        Aliases: ["*.edit.dev.example.com"],
        DefaultCacheBehavior: Match.objectLike({
          CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
          OriginRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac",
          ViewerProtocolPolicy: "redirect-to-https",
          AllowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"],
          LambdaFunctionAssociations: Match.arrayWith([
            Match.objectLike({ EventType: "viewer-request" }),
            Match.objectLike({ EventType: "origin-request" }),
          ]),
        }),
        Origins: [
          Match.objectLike({
            DomainName: "microvm-placeholder.example.com",
            CustomOriginConfig: Match.objectLike({ OriginProtocolPolicy: "https-only" }),
          }),
        ],
      }),
    });
    expect(template.findResources("AWS::CloudFront::KeyValueStore")).toEqual({});

    const edge = app.node.children.find(
      (child): child is Stack => Stack.isStack(child) && child.region === "us-east-1",
    );
    if (!edge) throw new Error("expected a us-east-1 edge stack");
    const edgeTemplate = Template.fromJSON(
      assembly.getStackByName(edge.stackName).template as Record<string, unknown>,
    );
    edgeTemplate.resourceCountIs("AWS::Lambda::Function", 2);
    edgeTemplate.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "orders-edit-sessions-viewer",
      Runtime: "nodejs24.x",
      Architectures: ["x86_64"],
      MemorySize: 128,
      Timeout: 3,
      Handler: "index.handler",
      Environment: Match.absent(),
    });
    edgeTemplate.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "orders-edit-sessions-origin",
      Runtime: "nodejs24.x",
      Architectures: ["x86_64"],
      MemorySize: 256,
      Timeout: 10,
      Handler: "index.handler",
      Environment: Match.absent(),
    });
    edgeTemplate.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "dynamodb:GetItem",
          }),
        ]),
      },
    });
    const edgeJson = JSON.stringify(edgeTemplate.toJSON());
    expect(edgeJson).toContain("table/orders-edit-sessions");
    expect(edgeJson).not.toContain("Fn::ImportValue");
    edgeTemplate.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Principal: { Service: "edgelambda.amazonaws.com" },
          }),
        ]),
      },
    });

    const configs = findFiles(assembly.directory, "session-config.json").map((file) =>
      readFileSync(file, "utf8"),
    );
    expect(configs).toContain(
      JSON.stringify({ tableName: "orders-edit-sessions", region: "eu-west-1" }),
    );
  });
});
