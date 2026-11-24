import { ServiceError } from "../../platform/errors.ts";
import type { ProviderResponse } from "../provider.ts";

const maximumResponseBytes = 8 * 1024 * 1024;

/** Slack Web, Audit, SCIM and Status use different success envelopes but share HTTP limits. */
export async function readSlackResponse(response: ProviderResponse): Promise<unknown> {
  if (response.status === 429) {
    response.body.destroy();
    const value = response.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    const retryAfterSeconds = value && /^\d+$/.test(value) ? Number(value) : undefined;
    throw new ServiceError(
      429,
      "slack-rate-limited",
      "Slack rate limit reached; the operation was not retried",
      {
        upstream: "may-have-been-sent",
        ...(retryAfterSeconds !== undefined && Number.isSafeInteger(retryAfterSeconds)
          ? { retryAfterSeconds }
          : {}),
      },
    );
  }
  if (response.status < 200 || response.status >= 300) {
    response.body.destroy();
    throw new ServiceError(502, "slack-http-error", "Slack returned an unsuccessful HTTP status", {
      upstream: "may-have-been-sent",
    });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maximumResponseBytes) {
      response.body.destroy();
      throw new ServiceError(
        502,
        "slack-response-too-large",
        "Slack response exceeds the named operation limit",
        { upstream: "may-have-been-sent" },
      );
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ServiceError(
      502,
      "slack-invalid-response",
      "Slack returned an invalid JSON response",
      { upstream: "may-have-been-sent" },
    );
  }
}
