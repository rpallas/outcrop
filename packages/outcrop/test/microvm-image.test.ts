import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Match, Template } from "aws-cdk-lib/assertions";
import { PlatformFunction } from "../src/constructs/function";
import { PlatformMicrovmImage } from "../src/constructs/microvm-image";
import type { PlatformStack } from "../src/core/platform-stack";
import { HANDLER_ENTRY, testStack } from "./fixtures";

const MICROVM_DIRECTORY = path.join(__dirname, "fixtures", "microvm");

const writeImageDir = (files: Record<string, string>): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "outcrop-microvm-"));
  writeFileSync(
    path.join(dir, "Dockerfile"),
    'FROM public.ecr.aws/lambda/microvms:al2023-minimal\nCMD ["node", "app.js"]\n',
  );
  writeFileSync(path.join(dir, "app.js"), "console.log('template');\n");
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), contents);
  }
  return dir;
};

const codeArtifact = (stack: PlatformStack): unknown => {
  const resources = Template.fromStack(stack).findResources("AWS::Lambda::MicrovmImage");
  const resource = Object.values(resources)[0] as
    { Properties?: { CodeArtifact?: unknown } } | undefined;
  return resource?.Properties?.CodeArtifact;
};

describe("PlatformMicrovmImage", () => {
  it("builds an ARM64 image from a code asset with platform names", () => {
    const stack = testStack();
    const image = new PlatformMicrovmImage(stack, "Preview", {
      directory: MICROVM_DIRECTORY,
      baseImageVersion: "4",
      hooks: {
        port: 3000,
        microvmImageHooks: { ready: "ENABLED" },
        microvmHooks: { run: "ENABLED" },
      },
    });
    const template = Template.fromStack(stack);
    template.hasResourceProperties("AWS::Lambda::MicrovmImage", {
      Name: "orders-preview",
      BaseImageArn: Match.anyValue(),
      BaseImageVersion: "4",
      CpuConfigurations: [{ Architecture: "ARM_64" }],
      Resources: [{ MinimumMemoryInMiB: 2048 }],
      AdditionalOsCapabilities: [],
      EgressNetworkConnectors: [Match.anyValue()],
      EnvironmentVariables: [],
      Hooks: {
        Port: 3000,
        MicrovmImageHooks: { Ready: "ENABLED" },
        MicrovmHooks: { Run: "ENABLED" },
      },
      Logging: { CloudWatch: { LogGroup: Match.anyValue() } },
      Tags: Match.arrayWith([
        { Key: "platform:managed-by", Value: "outcrop" },
        { Key: "platform:service", Value: "orders" },
      ]),
      CodeArtifact: { Uri: Match.anyValue() },
      BuildRoleArn: Match.anyValue(),
    });
    template.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "orders-preview-build",
      AssumeRolePolicyDocument: {
        Statement: [Match.objectLike({ Principal: { Service: "lambda.amazonaws.com" } })],
      },
    });
    template.hasResourceProperties("AWS::IAM::Role", { RoleName: "orders-preview-run" });
    template.hasResourceProperties("AWS::Logs::LogGroup", {
      LogGroupName: "/aws/lambda-microvms/orders-preview",
    });
    template.hasResource("AWS::Lambda::MicrovmImage", { DeletionPolicy: "Delete" });
    const json = JSON.stringify(template.toJSON());
    expect(json).toContain("microvm-image:al2023-1");
    expect(json).toContain("network-connector:INTERNET_EGRESS");
    expect(json).toContain("eu-west-1");
    expect(image.imageName).toBe("orders-preview");
    expect(image.imageArn).toBeDefined();
  });

  it("prefixes preview names and retains a protected image", () => {
    const preview = testStack({ preview: true, previewId: "abc-123" });
    new PlatformMicrovmImage(preview, "Preview", {
      directory: MICROVM_DIRECTORY,
      baseImageVersion: "4",
    });
    Template.fromStack(preview).hasResourceProperties("AWS::Lambda::MicrovmImage", {
      Name: "abc-123-orders-preview",
    });

    const prod = testStack({ env: "prod" });
    new PlatformMicrovmImage(prod, "Preview", {
      directory: MICROVM_DIRECTORY,
      baseImageVersion: "4",
    });
    Template.fromStack(prod).hasResource("AWS::Lambda::MicrovmImage", {
      DeletionPolicy: "Retain",
    });
  });

  it("grants run, suspend, resume, terminate, create auth token, and pass role", () => {
    const stack = testStack();
    const image = new PlatformMicrovmImage(stack, "Preview", {
      directory: MICROVM_DIRECTORY,
      baseImageVersion: "4",
    });
    const fn = new PlatformFunction(stack, "Handler", { entry: HANDLER_ENTRY });
    image.grantRun(fn);
    const template = Template.fromStack(stack);
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: [
              "lambda:RunMicrovm",
              "lambda:SuspendMicrovm",
              "lambda:ResumeMicrovm",
              "lambda:TerminateMicrovm",
              "lambda:CreateMicrovmAuthToken",
            ],
            Effect: "Allow",
            Resource: Match.anyValue(),
          }),
          Match.objectLike({
            Action: "iam:PassRole",
            Effect: "Allow",
            Condition: { StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" } },
          }),
        ]),
      },
    });
  });

  it("rebuilds when the Dockerfile or template changes and ignores .env", () => {
    const synthesize = (files: Record<string, string>): unknown => {
      const stack = testStack();
      new PlatformMicrovmImage(stack, "Preview", {
        directory: writeImageDir(files),
        baseImageVersion: "4",
      });
      return codeArtifact(stack);
    };

    const baseline = synthesize({});
    expect(synthesize({ ".env": "TOKEN=one\n" })).toEqual(baseline);
    expect(synthesize({ ".env": "TOKEN=two\n" })).toEqual(baseline);
    expect(synthesize({ "app.js": "console.log('edited');\n" })).not.toEqual(baseline);
    expect(
      synthesize({
        Dockerfile:
          'FROM public.ecr.aws/lambda/microvms:al2023-minimal\nCMD ["node", "edited.js"]\n',
      }),
    ).not.toEqual(baseline);
  });

  it("rejects a runtime hook without the ready hook", () => {
    const stack = testStack();
    expect(
      () =>
        new PlatformMicrovmImage(stack, "Preview", {
          directory: MICROVM_DIRECTORY,
          baseImageVersion: "4",
          hooks: { port: 3000, microvmHooks: { suspend: "ENABLED" } },
        }),
    ).toThrow(/ready hook/);
  });

  it("rejects enabled hooks without a port", () => {
    const stack = testStack();
    expect(
      () =>
        new PlatformMicrovmImage(stack, "Preview", {
          directory: MICROVM_DIRECTORY,
          baseImageVersion: "4",
          hooks: { microvmImageHooks: { ready: "ENABLED" } },
        }),
    ).toThrow(/hooks\.port/);
  });

  it("rejects a missing Dockerfile, baked secrets, and a Next.js image without types", () => {
    const stack = testStack();
    const empty = mkdtempSync(path.join(tmpdir(), "outcrop-microvm-empty-"));
    expect(
      () =>
        new PlatformMicrovmImage(stack, "Missing", {
          directory: empty,
          baseImageVersion: "4",
        }),
    ).toThrow(/Dockerfile/);

    expect(
      () =>
        new PlatformMicrovmImage(stack, "Secret", {
          directory: MICROVM_DIRECTORY,
          baseImageVersion: "4",
          environmentVariables: [{ key: "AUTH0_CLIENT_SECRET", value: "injected-later" }],
        }),
    ).toThrow(/Do not bake secrets/);

    const nextDir = writeImageDir({
      "package.json": JSON.stringify({ dependencies: { next: "16.0.0" } }),
    });
    expect(
      () =>
        new PlatformMicrovmImage(stack, "Next", {
          directory: nextDir,
          baseImageVersion: "4",
        }),
    ).toThrow(/typescript/);

    const ready = writeImageDir({
      "package.json": JSON.stringify({
        dependencies: { next: "16.0.0" },
        devDependencies: {
          typescript: "6.0.0",
          "@types/node": "22.0.0",
          "@types/react": "19.0.0",
          "@types/react-dom": "19.0.0",
        },
      }),
    });
    expect(
      () =>
        new PlatformMicrovmImage(stack, "NextReady", {
          directory: ready,
          baseImageVersion: "4",
        }),
    ).not.toThrow();
  });
});
