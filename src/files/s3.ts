import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { invalid, ServiceError } from "../platform/errors.ts";
import {
  compareKeys,
  type FilesBackend,
  type ListedObject,
  prepareDownload,
  stableId,
} from "./backend.ts";
import type { RemoteFilesConfiguration } from "./config.ts";
import { GcsHmacSigner } from "./gcs-signer.ts";

export type { ListedObject } from "./backend.ts";

// Object bodies stream on their own connection pool, so slow or many downloads cannot queue
// bucket checks, listings and removals behind them. Each pool is bounded; requests beyond it wait
// for a free connection. The socket timeout is an inactivity bound: a stalled store or a reader
// that stops draining for this long releases its connection rather than holding it forever.
const CONTROL_SOCKETS = 50;
const STREAM_SOCKETS = 100;
const CONNECT_TIMEOUT_MS = 10_000;
const SOCKET_IDLE_TIMEOUT_MS = 120_000;

function requestHandler(maxSockets: number, ca: string | undefined): NodeHttpHandler {
  return new NodeHttpHandler({
    connectionTimeout: CONNECT_TIMEOUT_MS,
    socketTimeout: SOCKET_IDLE_TIMEOUT_MS,
    httpAgent: new http.Agent({ keepAlive: true, maxSockets }),
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets, ...(ca ? { ca } : {}) }),
  });
}

type ListCandidate = { sortKey: string; row: ListedObject };

function asServiceError(error: unknown, op: string): ServiceError {
  if (error instanceof ServiceError) return error;
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number }; Code?: string };
  const status = e.$metadata?.httpStatusCode;
  const code = e.name ?? e.Code ?? "";
  if (status === 404 || code === "NotFound" || code === "NoSuchKey")
    return new ServiceError(404, "files-not-found", "Object not found");
  if (status === 403 || code === "AccessDenied")
    return new ServiceError(403, "files-forbidden", "Files object access was denied");
  if (
    status === 412 ||
    status === 409 ||
    code === "PreconditionFailed" ||
    code === "ConditionalRequestConflict"
  )
    return new ServiceError(400, "files-already-exists", "The resource already exists");
  return new ServiceError(502, "files-backend-error", `Files ${op} failed`, {
    fields: [{ path: "storage", rule: `s3:${status ?? code ?? "unknown"}` }],
  });
}

/** A truncated listing must advance, including across token cycles. */
function nextPage(
  response: { IsTruncated?: boolean | undefined; NextContinuationToken?: string | undefined },
  seen: Set<string>,
): string | undefined {
  if (!response.IsTruncated) return undefined;
  const next = response.NextContinuationToken;
  if (!next || seen.has(next))
    throw new ServiceError(
      502,
      "files-backend-error",
      "Files listing returned invalid continuation",
    );
  seen.add(next);
  return next;
}

export class S3Store implements FilesBackend {
  readonly #client: S3Client;
  readonly #streams: S3Client;
  readonly #bucket: string;

  constructor(config: RemoteFilesConfiguration) {
    this.#bucket = config.bucket;
    const clientConfig: S3ClientConfig = {
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
      },
    };
    // Cloud Storage takes its create-only precondition only on natively signed requests.
    if (config.backend === "gcs") clientConfig.signer = new GcsHmacSigner(config);
    this.#client = new S3Client({
      ...clientConfig,
      requestHandler: requestHandler(CONTROL_SOCKETS, config.ca),
    });
    this.#streams = new S3Client({
      ...clientConfig,
      requestHandler: requestHandler(STREAM_SOCKETS, config.ca),
    });
  }

  async close(): Promise<void> {
    this.#client.destroy();
    this.#streams.destroy();
  }

  bucketMarkerKey(workspaceId: string, bucket: string): string {
    return `${workspaceId}/files/_meta/buckets/${bucket}.json`;
  }

  async createBucket(workspaceId: string, bucket: string): Promise<void> {
    const key = this.bucketMarkerKey(workspaceId, bucket);
    try {
      await this.#client.send(
        new PutObjectCommand({
          Bucket: this.#bucket,
          Key: key,
          Body: Buffer.from(
            JSON.stringify({ bucket, workspaceId, createdAt: new Date().toISOString() }),
          ),
          ContentType: "application/json",
          IfNoneMatch: "*",
        }),
      );
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === "PreconditionFailed" || e.$metadata?.httpStatusCode === 412)
        throw new ServiceError(409, "files-bucket-already-exists", "The bucket already exists");
      throw asServiceError(error, "createBucket");
    }
  }

  async bucketExists(workspaceId: string, bucket: string): Promise<boolean> {
    try {
      await this.#client.send(
        new HeadObjectCommand({
          Bucket: this.#bucket,
          Key: this.bucketMarkerKey(workspaceId, bucket),
        }),
      );
      return true;
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === "NoSuchKey" || e.name === "NotFound" || e.$metadata?.httpStatusCode === 404)
        return false;
      throw asServiceError(error, "bucket");
    }
  }

  async listBuckets(workspaceId: string): Promise<{ name: string }[]> {
    try {
      const prefix = `${workspaceId}/files/_meta/buckets/`;
      const buckets: { name: string }[] = [];
      let continuationToken: string | undefined;
      const seenTokens = new Set<string>();
      do {
        const response = await this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.#bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
            MaxKeys: 1000,
          }),
        );
        for (const item of response.Contents ?? []) {
          const key = item.Key ?? "";
          if (key.startsWith(prefix) && key.endsWith(".json")) {
            buckets.push({ name: key.slice(prefix.length, -5) });
          }
        }
        continuationToken = nextPage(response, seenTokens);
      } while (continuationToken);
      buckets.sort((a, b) => compareKeys(a.name, b.name));
      return buckets;
    } catch (error) {
      throw asServiceError(error, "listBuckets");
    }
  }

  async putObject(input: {
    key: string;
    body: Uint8Array | Buffer | Readable;
    contentLength?: number | undefined;
    contentType?: string | undefined;
    cacheControl?: string | undefined;
    ifNoneMatch?: boolean;
  }): Promise<{ etag?: string | undefined }> {
    if (Buffer.byteLength(input.key, "utf8") > 1024)
      throw invalid([{ path: "path", rule: "complete-object-key-max-1024-utf8-bytes" }]);
    try {
      const response = await this.#client.send(
        new PutObjectCommand({
          Bucket: this.#bucket,
          Key: input.key,
          Body: input.body,
          ...(input.contentLength !== undefined ? { ContentLength: input.contentLength } : {}),
          ...(input.contentType ? { ContentType: input.contentType } : {}),
          ...(input.cacheControl ? { CacheControl: input.cacheControl } : {}),
          ...(input.ifNoneMatch ? { IfNoneMatch: "*" } : {}),
        }),
      );
      return { etag: response.ETag ?? undefined };
    } catch (error) {
      throw asServiceError(error, "upload");
    }
  }

  async getObject(
    key: string,
    signal?: AbortSignal,
  ): Promise<{
    body: Readable;
    size?: number;
    contentType?: string;
    cacheControl?: string;
    etag?: string;
  }> {
    try {
      const response = await this.#streams.send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: key }),
        signal ? { abortSignal: signal } : {},
      );
      const body = response.Body;
      if (!body) throw new ServiceError(404, "files-not-found", "Object not found");
      const stream =
        body instanceof Readable ? body : Readable.fromWeb(body.transformToWebStream() as any);
      await prepareDownload(stream, signal);
      return {
        body: stream,
        ...(response.ContentLength !== undefined ? { size: response.ContentLength } : {}),
        ...(response.ContentType ? { contentType: response.ContentType } : {}),
        ...(response.CacheControl ? { cacheControl: response.CacheControl } : {}),
        ...(response.ETag ? { etag: response.ETag } : {}),
      };
    } catch (error) {
      throw asServiceError(error, "download");
    }
  }

  async deleteObjects(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    try {
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        const response = await this.#client.send(
          new DeleteObjectsCommand({
            Bucket: this.#bucket,
            Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: false },
          }),
        );
        const errors = response.Errors ?? [];
        if (errors.length > 0) {
          throw new ServiceError(502, "files-backend-error", "Files remove failed", {
            fields: errors.map((e) => ({
              path: e.Key ?? "storage",
              rule: `s3:${e.Code ?? e.Message ?? "delete-error"}`,
            })),
          });
        }
      }
    } catch (error) {
      throw asServiceError(error, "remove");
    }
  }

  async listObjects(
    prefix: string,
    options: { limit: number; offset: number; search?: string | undefined },
  ): Promise<ListedObject[]> {
    try {
      const wanted = options.offset + options.limit;
      const maxKeys = Math.min(1000, Math.max(100, wanted));
      const candidates: ListCandidate[] = [];
      const search = options.search?.toLowerCase();
      let continuationToken: string | undefined;
      const seenTokens = new Set<string>();
      while (candidates.length < wanted) {
        const response = await this.#client.send(
          new ListObjectsV2Command({
            Bucket: this.#bucket,
            Prefix: prefix,
            Delimiter: "/",
            ContinuationToken: continuationToken,
            MaxKeys: maxKeys,
          }),
        );
        for (const cp of response.CommonPrefixes ?? []) {
          const folderKey = cp.Prefix ?? "";
          if (!folderKey.startsWith(prefix) || folderKey.length === prefix.length) continue;
          const rest = folderKey.slice(prefix.length);
          const name = rest.endsWith("/") ? rest.slice(0, -1) : rest;
          if (!name || (search && !name.toLowerCase().includes(search))) continue;
          candidates.push({
            sortKey: folderKey,
            row: {
              name,
              id: null,
              updated_at: null,
              created_at: null,
              last_accessed_at: null,
              metadata: null,
            },
          });
        }
        for (const item of response.Contents ?? []) {
          const key = item.Key ?? "";
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          if (!rest || rest.includes("/")) continue;
          if (search && !rest.toLowerCase().includes(search)) continue;
          const lastModified = item.LastModified?.toISOString() ?? null;
          candidates.push({
            sortKey: key,
            row: {
              name: rest,
              id: stableId(key),
              updated_at: lastModified,
              created_at: null,
              last_accessed_at: null,
              metadata: {
                ...(item.Size !== undefined ? { size: item.Size } : {}),
                ...(item.ETag ? { etag: item.ETag } : {}),
              },
            },
          });
        }
        continuationToken = nextPage(response, seenTokens);
        if (!continuationToken) break;
      }
      candidates.sort((a, b) => compareKeys(a.sortKey, b.sortKey));
      return candidates.slice(options.offset, options.offset + options.limit).map((c) => c.row);
    } catch (error) {
      throw asServiceError(error, "list");
    }
  }
}
