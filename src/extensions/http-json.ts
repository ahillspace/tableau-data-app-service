import { ServiceError } from "../platform/errors.ts";
import type { ProviderResponse } from "./provider.ts";

const maximumResponseBytes = 8 * 1024 * 1024;

async function readBytes(response: ProviderResponse, provider: string): Promise<Buffer> {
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
  return Buffer.concat(chunks, size);
}
function parseJson(text: string, provider: string): unknown {
  try {
    return JSON.parse(text);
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

/** Decode a bounded JSON body, including provider-specific error envelopes when requested. */
export async function readProviderJsonBody(
  response: ProviderResponse,
  provider = "Provider",
): Promise<unknown> {
  return parseJson((await readBytes(response, provider)).toString("utf8"), provider);
}

function checkStatus(response: ProviderResponse, provider: string) {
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
}

/** Each operation owns its success envelope. These readers never retry a request. */
export async function readProviderJson(
  response: ProviderResponse,
  provider = "Provider",
): Promise<unknown> {
  checkStatus(response, provider);
  return readProviderJsonBody(response, provider);
}

/** Read a bounded binary export without applying text decoding. */
export async function readProviderBytes(
  response: ProviderResponse,
  provider: string,
): Promise<Buffer> {
  checkStatus(response, provider);
  return readBytes(response, provider);
}

/** Some webhook APIs acknowledge success with a short text response. */
export async function readProviderText(
  response: ProviderResponse,
  provider = "Provider",
): Promise<string> {
  checkStatus(response, provider);
  return (await readBytes(response, provider)).toString("utf8");
}

/** Parse complete JSON Lines records inside the same byte budget as a single JSON result. */
export async function readProviderJsonLines(
  response: ProviderResponse,
  maxRows: number,
  provider = "Provider",
): Promise<unknown[]> {
  return parseProviderJsonLines(await readProviderText(response, provider), maxRows, provider);
}

export function parseProviderJsonLines(text: string, maxRows: number, provider: string): unknown[] {
  const rows: unknown[] = [];
  let start = 0;
  while (start < text.length) {
    if (rows.length === maxRows)
      throw new ServiceError(
        502,
        provider.toLowerCase() + "-response-too-large",
        provider + " result exceeds the named operation row limit",
        { upstream: "may-have-been-sent" },
      );
    const end = text.indexOf("\n", start);
    rows.push(parseJson(text.slice(start, end < 0 ? undefined : end), provider));
    if (end < 0) break;
    start = end + 1;
  }
  return rows;
}
