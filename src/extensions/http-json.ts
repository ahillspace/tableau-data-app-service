import { isUtf8 } from "node:buffer";
import { parseRfc7231DateTime } from "@smithy/core/serde";
import { ServiceError } from "../platform/errors.ts";
import { classifyFailure } from "../platform/outbound.ts";
import type { ProviderResponse } from "./provider.ts";

const maximumResponseBytes = 8 * 1024 * 1024;
type JsonReadOptions = {
  /** Preserve throughout the body, or within a root-relative path. A null segment selects each array entry. */
  preserveUnsafeIntegers?: boolean | readonly (string | null)[];
};

async function readBytes(response: ProviderResponse, provider: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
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
  } catch (error) {
    throw classifyFailure(error, provider, "response-body");
  }
  return Buffer.concat(chunks, size);
}
function invalidJsonResponse(provider: string): ServiceError {
  return new ServiceError(
    502,
    `${provider.toLowerCase()}-invalid-response`,
    `${provider} returned an invalid JSON response`,
    { upstream: "may-have-been-sent" },
  );
}

function decodeJsonText(bytes: Buffer, provider: string): string {
  if (!isUtf8(bytes)) throw invalidJsonResponse(provider);
  return bytes.toString("utf8");
}

function parseJson(text: string, provider: string, options: JsonReadOptions = {}): unknown {
  try {
    const path =
      typeof options.preserveUnsafeIntegers === "object"
        ? options.preserveUnsafeIntegers
        : undefined;
    const sources = path ? new Map<object, Map<string, string>>() : undefined;
    const parsed: unknown = JSON.parse(
      text,
      options.preserveUnsafeIntegers
        ? function (this: object, key: string, value: unknown, context?: { source?: string }) {
            if (
              typeof value !== "number" ||
              !Number.isInteger(value) ||
              Number.isSafeInteger(value)
            )
              return value;
            if (typeof context?.source !== "string") throw Error();
            if (!sources) return context.source;
            let holder = sources.get(this);
            if (!holder) {
              holder = new Map();
              sources.set(this, holder);
            }
            holder.set(key, context.source);
            return value;
          }
        : undefined,
    );
    if (path && sources && sources.size > 0) {
      // The reviver runs bottom-up; retain source text until the selected subtrees are known.
      const preserve = (value: unknown): void => {
        if (typeof value !== "object" || value === null) return;
        const integers = sources.get(value);
        for (const key of Object.keys(value)) {
          const source = integers?.get(key);
          if (source !== undefined) (value as Record<string, unknown>)[key] = source;
          else preserve((value as Record<string, unknown>)[key]);
        }
      };
      const select = (value: unknown, index: number): void => {
        if (index === path.length) {
          preserve(value);
          return;
        }
        const key = path[index];
        if (key === null) {
          if (Array.isArray(value)) for (const entry of value) select(entry, index + 1);
        } else if (
          typeof key === "string" &&
          typeof value === "object" &&
          value !== null &&
          Object.hasOwn(value, key)
        )
          select((value as Record<string, unknown>)[key], index + 1);
      };
      select(parsed, 0);
    }
    return parsed;
  } catch {
    throw invalidJsonResponse(provider);
  }
}

/** Decode a bounded JSON body, including provider-specific error envelopes when requested. */
export async function readProviderJsonBody(
  response: ProviderResponse,
  provider = "Provider",
  options: JsonReadOptions = {},
): Promise<unknown> {
  return parseJson(
    decodeJsonText(await readBytes(response, provider), provider),
    provider,
    options,
  );
}

export function retryAfterSeconds(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  try {
    const date = parseRfc7231DateTime(value);
    if (date && /^[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} /.test(value)) {
      // The dependency's RFC 850 cutoff uses 365-day years; HTTP requires calendar years.
      const now = new Date();
      const cutoff = new Date(now);
      cutoff.setUTCFullYear(now.getUTCFullYear() + 50);
      const year = Math.floor(cutoff.getUTCFullYear() / 100) * 100 + (date.getUTCFullYear() % 100);
      date.setUTCFullYear(year);
      if (date > cutoff) date.setUTCFullYear(year - 100);
    }
    const time = date?.getTime();
    return time !== undefined ? Math.max(0, Math.ceil((time - Date.now()) / 1000)) : undefined;
  } catch {
    return undefined;
  }
}

function checkStatus(response: ProviderResponse, provider: string) {
  if (response.status === 429) {
    response.body.destroy();
    const header = response.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1];
    const seconds = retryAfterSeconds(header);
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
  options: JsonReadOptions = {},
): Promise<unknown> {
  checkStatus(response, provider);
  return readProviderJsonBody(response, provider, options);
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
  return parseProviderJsonLines(
    decodeJsonText(await readProviderBytes(response, provider), provider),
    maxRows,
    provider,
  );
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
