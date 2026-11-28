import { readFileSync } from "node:fs";
import path from "node:path";
import type { CloudFrontRequestHandler } from "aws-lambda";
import { DynamoDBClient, GetItemCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";
import {
  MicrovmSessionAttribute,
  type MicrovmSessionRecord,
  routeMicrovmOriginRequest,
} from "./microvm-session";

interface SessionLookupConfig {
  readonly tableName: string;
  readonly region: string;
}

const isSessionLookupConfig = (value: unknown): value is SessionLookupConfig => {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const tableName = record["tableName"];
  const region = record["region"];
  return (
    typeof tableName === "string" &&
    tableName.length > 0 &&
    typeof region === "string" &&
    region.length > 0
  );
};

const loadConfig = (): SessionLookupConfig => {
  const raw: unknown = JSON.parse(
    readFileSync(path.join(__dirname, "session-config.json"), "utf8"),
  );
  if (!isSessionLookupConfig(raw)) {
    throw new Error("session-config.json must contain tableName and region");
  }
  return raw;
};

/** Map a DynamoDB item onto a session record. Missing endpoint or token yields no session. */
export const sessionFromAttributes = (
  item: Record<string, AttributeValue> | undefined,
): MicrovmSessionRecord | undefined => {
  if (!item) return undefined;
  const endpoint = item[MicrovmSessionAttribute.endpoint]?.S;
  const token = item[MicrovmSessionAttribute.token]?.S;
  if (!endpoint || !token) return undefined;
  const port = item[MicrovmSessionAttribute.port]?.S;
  const expiresRaw = item[MicrovmSessionAttribute.expiresAt]?.N;
  const expiresAt = expiresRaw === undefined ? undefined : Number(expiresRaw);
  return {
    endpoint,
    token,
    ...(port ? { port } : {}),
    ...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
  };
};

let client: DynamoDBClient | undefined;

const clientFor = (region: string): DynamoDBClient => {
  client ??= new DynamoDBClient({ region });
  return client;
};

const lookupSession = async (
  config: SessionLookupConfig,
  hostname: string,
): Promise<MicrovmSessionRecord | undefined> => {
  const result = await clientFor(config.region).send(
    new GetItemCommand({
      TableName: config.tableName,
      Key: { [MicrovmSessionAttribute.hostname]: { S: hostname } },
      ConsistentRead: true,
      ProjectionExpression: "#endpoint, #token, #port, #expiresAt",
      ExpressionAttributeNames: {
        "#endpoint": MicrovmSessionAttribute.endpoint,
        "#token": MicrovmSessionAttribute.token,
        "#port": MicrovmSessionAttribute.port,
        "#expiresAt": MicrovmSessionAttribute.expiresAt,
      },
    }),
  );
  return sessionFromAttributes(result.Item);
};

/**
 * Origin-request: read the session for X-Viewer-Host and inject the MicroVM
 * proxy headers. Table name and region come from session-config.json because
 * Lambda@Edge cannot take environment variables.
 */
export const handler: CloudFrontRequestHandler = async (event) => {
  const config = loadConfig();
  return routeMicrovmOriginRequest(event, (hostname) => lookupSession(config, hostname));
};
