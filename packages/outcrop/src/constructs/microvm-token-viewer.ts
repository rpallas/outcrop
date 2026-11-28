import type { CloudFrontRequestHandler, CloudFrontRequestResult } from "aws-lambda";
import { captureViewerHost } from "./microvm-session";

const missingRecord = (): CloudFrontRequestResult => ({
  status: "400",
  statusDescription: "Bad Request",
  body: "Missing CloudFront record",
  headers: {
    "content-type": [{ key: "Content-Type", value: "text/plain; charset=utf-8" }],
    "cache-control": [{ key: "Cache-Control", value: "no-store" }],
  },
});

/** Viewer-request: copy Host to X-Viewer-Host before CloudFront replaces Host. */
export const handler: CloudFrontRequestHandler = (event) => {
  const request = event.Records[0]?.cf.request;
  if (!request) return Promise.resolve(missingRecord());
  return Promise.resolve(captureViewerHost(request));
};
