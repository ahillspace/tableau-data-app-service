import { ServiceError } from "../platform/errors.ts";
import type { ProviderResponse } from "./provider.ts";

const maximumResponseBytes = 8 * 1024 * 1024;

/** Decode one bounded response, including provider-specific error envelopes when requested. */
export async function readProviderJsonBody(
  response: ProviderResponse,
  provider = "Provider",
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maximumResponseBytes) {
      response.body.destroy();
      throw new ServiceError(
        502,
        `${provider.toLowerCase()}-response-too-large`,
        `${provider} response exceeds the named operation limit`,
        {
          upstream: "may-have-been-sent",
        },
      );
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new ServiceError(
      502,
      `${provider.toLowerCase()}-invalid-response`,
      `${provider} returned an invalid JSON response`,
      {
        upstream: "may-have-been-sent",
      },
    );
  }
}

/** Each operation owns its success envelope. This reader never retries a request. */
export async function readProviderJson(
  response: ProviderResponse,
  provider = "Provider",
): Promise<unknown> {
  if (response.status === 429) {
    response.body.destroy();
    const header = response.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    const seconds = header && /^\d+$/.test(header) ? Number(header) : undefined;
    throw new ServiceError(
      429,
      `${provider.toLowerCase()}-rate-limited`,
      `${provider} rate limit reached; the operation was not retried`,
      {
        upstream: "may-have-been-sent",
        upstreamStatus: 429,
        ...(seconds !== undefined && Number.isSafeInteger(seconds)
          ? { retryAfterSeconds: seconds }
          : {}),
      },
    );
  }
  if (response.status < 200 || response.status >= 300) {
    response.body.destroy();
    throw new ServiceError(
      502,
      `${provider.toLowerCase()}-http-error`,
      `${provider} returned HTTP ${response.status}`,
      {
        upstreamStatus: response.status,
        upstream: "may-have-been-sent",
      },
    );
  }
  return readProviderJsonBody(response, provider);
}
