import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { escapeHtml, scriptJson, sendErrorPage, sendPage } from "../http/pages.ts";
import { query as queryParameter } from "../http/request.ts";
import { interactiveSession, toTableau } from "../http/routes/identity.ts";
import type { ServiceDeployment, ServiceDiscovery, ServiceGuards } from "../http/services.ts";
import type { IdentityService } from "../identity/sessions.ts";
import type { Principal } from "../identity/types.ts";
import { invalid, ServiceError } from "../platform/errors.ts";
import { fieldErrorOptions, fieldErrors } from "../platform/validation.ts";
import type { Sealer } from "../sealing/sealer.ts";
import {
  requireActive,
  type State,
  type Workspace,
  workspaceNotFound,
} from "../storage/registry.ts";
import {
  BUCKET_NAME_MAX_LENGTH,
  FILES_OBJECT_PREFIX,
  type FilesBackend,
  MAX_SIGNED_URL_SECONDS,
  OBJECT_PATH_MAX_LENGTH,
  stableId,
} from "./backend.ts";
import type { FilesConfiguration } from "./config.ts";
import {
  attachmentDisposition,
  Downloads,
  downloadName,
  downloadPath,
  FILES_DOWNLOAD,
} from "./downloads.ts";
import { LocalStore } from "./local.ts";
import { S3Store } from "./s3.ts";

export const FILES = "/v1/storage/workspaces";
const CONTRACT = "/v1/tools/specification.html#documents/files";
const uuid = z.uuid();

export interface FilesWorkspaceAuthority {
  find(principal: Principal, id: string): Promise<Workspace>;
  list(principal: Principal): Promise<Workspace[]>;
  /** A signed link grants access to an object independently of workspace membership. */
  state(id: string): Promise<State | undefined>;
}

const id = (value: unknown) => {
  const parsed = uuid.safeParse(value);
  if (!parsed.success)
    throw new ServiceError(404, "storage-workspace-not-found", "No accessible storage workspace");
  return parsed.data;
};
const bucketName = z
  .string()
  .min(1)
  .max(BUCKET_NAME_MAX_LENGTH)
  .regex(/^[A-Za-z0-9._-]+$/);
const addressedBucket = z.preprocess(
  (value) => (value === "~." ? "." : value === "~.." ? ".." : value),
  bucketName,
);
const objectPath = z
  .string()
  .min(1)
  .max(OBJECT_PATH_MAX_LENGTH)
  .refine(
    (v) =>
      v.isWellFormed() &&
      !v.includes("\0") &&
      !v.startsWith("/") &&
      !v.includes("//") &&
      !v.split("/").includes(".."),
  );
// Validate the complete field, including parameter values, rather than a forgiving MIME parser.
// RFC 9110 parameters permit empty semicolon segments; named parameters still require a value.
// Quoted values allow HTTP quoted-pairs and obs-text without accepting header control bytes.
const mediaType = z
  .string()
  .regex(
    /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*;[ \t]*(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+=(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+|"(?:[\t\x20\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"))?)*[ \t]*$/,
    "media-type",
  );
const uploadOptions = z
  .object({
    upsert: z.union([z.boolean(), z.enum(["true", "false"])]).optional(),
    contentType: mediaType.optional(),
    cacheControl: z.union([z.string(), z.number()]).optional(),
  })
  .partial();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value, fieldErrorOptions);
  if (!result.success) throw invalid(fieldErrors(result.error));
  return result.data;
}

function handle(
  guard: (request: FastifyRequest) => Promise<Principal>,
  run: (request: FastifyRequest, reply: FastifyReply, principal: Principal) => unknown,
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("x-tdas-request-id", request.id);
    const principal = await guard(request);
    try {
      return await run(request, reply, principal);
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(503, "files-unavailable", "Files could not complete the request.");
    }
  };
}

function bucketObjectKey(workspaceId: string, bucket: string, path: string): string {
  return `${workspaceId}/${FILES_OBJECT_PREFIX}/${bucket}/${path}`;
}
function bucketPrefix(workspaceId: string, bucket: string, prefix = ""): string {
  const base = `${workspaceId}/${FILES_OBJECT_PREFIX}/${bucket}/`;
  return prefix ? `${base}${prefix.replace(/^\/+/, "")}` : base;
}
function canWrite(access: Workspace["access"]): boolean {
  return access === "owner" || access === "edit";
}
function normalizeCacheControl(value: string | number | undefined): string {
  if (value === undefined) return "max-age=3600";
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return `max-age=${raw}`;
  return raw;
}
function uploadBody(request: FastifyRequest): { body: Readable; contentLength?: number } {
  const body = request.body as unknown;
  // Fastify leaves an empty request without a media type unparsed.
  if (body === undefined) return { body: Readable.from([]), contentLength: 0 };
  if (body && typeof (body as any).pipe === "function") {
    const raw = request.headers["content-length"];
    const n = typeof raw === "string" ? Number(raw) : Array.isArray(raw) ? Number(raw[0]) : NaN;
    return Number.isFinite(n) && n >= 0
      ? { body: body as any, contentLength: n }
      : { body: body as any };
  }
  if (Buffer.isBuffer(body)) return { body: Readable.from(body), contentLength: body.byteLength };
  if (body instanceof Uint8Array) {
    const b = Buffer.from(body);
    return { body: Readable.from(b), contentLength: b.byteLength };
  }
  if (typeof body === "string") {
    const b = Buffer.from(body);
    return { body: Readable.from(b), contentLength: b.byteLength };
  }
  throw invalid([{ path: "body", rule: "bytes" }]);
}

/** The page a browser tab shows for a signed link: it names the file and starts the download. */
function sendDownloadPage(reply: FastifyReply, name: string, start: string): FastifyReply {
  const file = escapeHtml(name);
  return sendPage(reply, {
    title: `Downloading ${name}`,
    body: `<h1>Your download is starting</h1><p>Getting <b class="filename">${file}</b> ready. Your browser saves it when it arrives, which can take a few seconds for a large file; you can close this tab after that.</p><p><a href="${escapeHtml(start)}">Start the download again</a></p>`,
    script: `location.replace(${scriptJson(start)});`,
  });
}

export class Files {
  readonly #authority: FilesWorkspaceAuthority;
  readonly #store: FilesBackend;
  readonly #downloads: Downloads;
  readonly #identity: IdentityService;
  constructor(
    authority: FilesWorkspaceAuthority,
    store: FilesBackend,
    downloads: Downloads,
    identity: IdentityService,
  ) {
    this.#authority = authority;
    this.#store = store;
    this.#downloads = downloads;
    this.#identity = identity;
  }

  async discover(principal: Principal): Promise<ServiceDiscovery> {
    try {
      const workspaces = await this.#authority.list(principal);
      return {
        state: "available",
        actions: workspaces.length ? [{ method: "GET", href: FILES }] : [],
      };
    } catch {
      return { state: "unavailable", reason: "files-unavailable" };
    }
  }

  async #admitted(principal: Principal, workspaceId: unknown, write: boolean): Promise<Workspace> {
    const w = await this.#authority.find(principal, id(workspaceId));
    requireActive(w);
    if (write && !canWrite(w.access))
      throw new ServiceError(403, "files-forbidden", "Workspace edit access is required");
    return w;
  }

  async #bucket(
    principal: Principal,
    workspaceId: unknown,
    bucket: string,
    write: boolean,
  ): Promise<Workspace> {
    const w = await this.#admitted(principal, workspaceId, write);
    if (!(await this.#store.bucketExists(w.id, bucket)))
      throw new ServiceError(404, "files-bucket-not-found", "Bucket not found");
    return w;
  }

  /** Fastify owns stream cancellation after send; the store needs it while opening bytes. */
  async #getObject(key: string, reply: FastifyReply) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    try {
      if (reply.raw.destroyed) cancel();
      return await this.#store.getObject(key, controller.signal);
    } finally {
      reply.raw.off("close", cancel);
    }
  }

  routes(app: FastifyInstance, guards: ServiceGuards) {
    const caller = (run: Parameters<typeof handle>[1]) => handle(guards.requireCaller, run);
    const byWorkspace = `${FILES}/:id/files`;

    // The grant names one object. The installation's current admission policy applies even to
    // links issued before a policy change, including the second request from the download page.
    // A browser tab that opens it gets a page first, which names the file and starts the download,
    // so the tab is never blank while the object streams; every other client gets the bytes.
    app.get(`${FILES_DOWNLOAD}/:recordId`, async (request, reply) => {
      reply.header("x-tdas-request-id", request.id);
      const tab = request.headers["sec-fetch-dest"] === "document";
      try {
        const restricted = await this.#identity.admission.isRestricted();
        if (restricted && !tab) {
          const principal = await guards.requireCaller(request);
          if (principal.kind !== "app")
            throw new ServiceError(
              403,
              "app-session-required",
              "Download links require a viewer sign-in",
            );
        }
        const { recordId } = request.params as { recordId: string };
        const query = request.query as { token?: unknown; download?: unknown };
        if (typeof query.token !== "string")
          throw new ServiceError(
            403,
            "files-download-invalid",
            "The signed download link is invalid or expired",
          );
        const { key, requireUnexpired } = this.#downloads.verify(recordId, query.token);
        if (
          restricted &&
          tab &&
          !(await interactiveSession({ identity: this.#identity }, request))
        ) {
          // Choose a pod on the download route. Keep this fixed return path in the one-use,
          // browser-bound sign-in transaction so only opaque OAuth state goes to Tableau.
          const path = downloadPath(recordId, query.token);
          return await toTableau(
            { identity: this.#identity },
            reply,
            path,
            queryParameter(request, "deployment"),
            (pod) => `${path}&deployment=${encodeURIComponent(pod)}`,
          );
        }
        // A link answers like its workspace: retired is gone, suspended and archived are inactive.
        const state = await this.#authority.state(key.slice(0, key.indexOf("/")));
        requireUnexpired();
        if (state === undefined || state === "retired") throw workspaceNotFound();
        if (state !== "active")
          throw new ServiceError(409, "storage-workspace-inactive", "The workspace is inactive");
        if (tab && query.download !== "1") {
          return sendDownloadPage(
            reply,
            downloadName(key),
            `${downloadPath(recordId, query.token)}&download=1`,
          );
        }
        const object = await this.#getObject(key, reply);
        reply.header("content-type", "application/octet-stream");
        if (object.size !== undefined) reply.header("content-length", object.size);
        reply.header("content-disposition", attachmentDisposition(key));
        reply.header("x-content-type-options", "nosniff");
        reply.header("content-security-policy", "default-src 'none'; sandbox");
        reply.header("referrer-policy", "no-referrer");
        reply.header("cache-control", "no-store");
        return reply.send(object.body);
      } catch (error) {
        const failure =
          error instanceof ServiceError
            ? error
            : new ServiceError(503, "files-unavailable", "Files could not complete the request.");
        if (tab) return sendErrorPage(reply, failure);
        throw failure;
      }
    });

    app.post(
      `${byWorkspace}/buckets`,
      caller(async (request, _reply, principal) => {
        const body = parse(
          z.object({
            name: bucketName.refine(
              (name) => name !== "." && name !== "..",
              "bucket-name-must-not-be-dot-segment",
            ),
          }),
          request.body,
        );
        const w = await this.#admitted(principal, (request.params as { id: string }).id, true);
        await this.#store.createBucket(w.id, body.name);
        return { data: { name: body.name }, error: null };
      }),
    );

    app.get(
      `${byWorkspace}/buckets`,
      caller(async (request, _reply, principal) => {
        const w = await this.#admitted(principal, (request.params as { id: string }).id, false);
        return { data: await this.#store.listBuckets(w.id), error: null };
      }),
    );

    app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("*", (_req, payload, done) => {
        done(null, payload);
      });

      scope.post(
        `${FILES}/:id/files/buckets/:bucket/objects`,
        caller(async (request, reply, principal) => {
          const params = request.params as { id: string; bucket: string };
          const bucket = parse(addressedBucket, params.bucket);
          if (bucket === "." || bucket === "..")
            throw invalid([
              { path: "bucket", rule: "legacy-dot-bucket-does-not-accept-new-uploads" },
            ]);
          const query = request.query as Record<string, unknown>;
          const path = parse(
            objectPath
              .refine((value) => !value.endsWith("/"), "file-name-must-not-end-in-slash")
              .refine(
                (value) => !value.split("/").includes("."),
                "file-name-must-not-contain-dot-segment",
              ),
            query.path,
          );
          const options = parse(uploadOptions, query);
          const upsert = options.upsert === true || options.upsert === "true";
          const w = await this.#bucket(principal, params.id, bucket, true);
          const key = bucketObjectKey(w.id, bucket, path);
          const upload = uploadBody(request);
          const contentType = parse(
            mediaType,
            options.contentType ?? request.headers["content-type"] ?? "application/octet-stream",
          );
          const cacheControl = normalizeCacheControl(options.cacheControl);
          await this.#store.putObject({
            key,
            body: upload.body,
            ...(upload.contentLength !== undefined ? { contentLength: upload.contentLength } : {}),
            contentType,
            cacheControl,
            ifNoneMatch: !upsert,
          });
          const objectId = stableId(key);
          reply.code(200);
          return { data: { path, id: objectId, fullPath: `${bucket}/${path}` }, error: null };
        }),
      );
    });

    app.get(
      `${FILES}/:id/files/buckets/:bucket/objects`,
      caller(async (request, reply, principal) => {
        const params = request.params as { id: string; bucket: string };
        const bucket = parse(addressedBucket, params.bucket);
        const path = parse(objectPath, (request.query as { path?: string }).path);
        const w = await this.#bucket(principal, params.id, bucket, false);
        const key = bucketObjectKey(w.id, bucket, path);
        const object = await this.#getObject(key, reply);
        reply.header("content-type", object.contentType ?? "application/octet-stream");
        if (object.size !== undefined) reply.header("content-length", object.size);
        // TDAS downloads stay no-store; object cacheControl is kept on the stored object.
        reply.header("cache-control", "no-store");
        if (object.etag) reply.header("etag", object.etag);
        return reply.send(object.body);
      }),
    );

    app.post(
      `${FILES}/:id/files/buckets/:bucket/list`,
      caller(async (request, _reply, principal) => {
        const params = request.params as { id: string; bucket: string };
        const bucket = parse(addressedBucket, params.bucket);
        const body = parse(
          z.object({
            prefix: z.string().max(1024).optional().default(""),
            limit: z.number().int().min(1).max(1000).optional().default(100),
            offset: z.number().int().min(0).optional().default(0),
            search: z.string().max(256).optional(),
          }),
          request.body ?? {},
        );
        const w = await this.#bucket(principal, params.id, bucket, false);
        const prefix = bucketPrefix(w.id, bucket, body.prefix);
        const data = await this.#store.listObjects(prefix, body);
        return { data, error: null };
      }),
    );

    app.post(
      `${FILES}/:id/files/buckets/:bucket/remove`,
      caller(async (request, _reply, principal) => {
        const params = request.params as { id: string; bucket: string };
        const bucket = parse(addressedBucket, params.bucket);
        const body = parse(z.object({ paths: z.array(objectPath).min(1).max(1000) }), request.body);
        const w = await this.#bucket(principal, params.id, bucket, true);
        const keys = body.paths.map((p) => bucketObjectKey(w.id, bucket, p));
        await this.#store.deleteObjects(keys);
        return { data: body.paths.map((name) => ({ name })), error: null };
      }),
    );

    app.post(
      `${FILES}/:id/files/buckets/:bucket/sign`,
      caller(async (request, _reply, principal) => {
        const params = request.params as { id: string; bucket: string };
        const bucket = parse(addressedBucket, params.bucket);
        const body = parse(
          z.object({
            path: objectPath,
            expiresIn: z.number().int().min(1).max(MAX_SIGNED_URL_SECONDS),
          }),
          request.body,
        );
        const w = await this.#bucket(principal, params.id, bucket, false);
        const key = bucketObjectKey(w.id, bucket, body.path);
        const signedUrl = this.#downloads.sign(key, body.expiresIn);
        return { data: { signedUrl }, error: null };
      }),
    );
  }
}

export type FilesDeploymentOptions = {
  sealer: Sealer;
  publicOrigin: string;
  identity: IdentityService;
};

export function filesDeployment(
  config: FilesConfiguration,
  authority: FilesWorkspaceAuthority | { unavailable: string },
  options: FilesDeploymentOptions,
): ServiceDeployment {
  return {
    id: "files",
    contractHref: CONTRACT,
    ...("reason" in config || "unavailable" in authority ? {} : { publicHref: FILES }),
    async open(guards) {
      const unavailable = (reason: string) => ({
        routes(app: FastifyInstance) {
          app.get(
            "/v1/admin/files",
            handle(guards.requireOperator, async () => ({ state: "unavailable", reason })),
          );
        },
        discover: async (): Promise<ServiceDiscovery> => ({
          state: "unavailable",
          reason: "files-unavailable",
        }),
      });
      if ("reason" in config) return unavailable(config.reason);
      if ("unavailable" in authority) return unavailable(authority.unavailable);
      const store: FilesBackend =
        config.backend === "local" ? new LocalStore(config) : new S3Store(config);
      // Local links keep their original wire format and cannot authorize reads from a remote store.
      const downloads = new Downloads(
        options.sealer,
        options.publicOrigin,
        config.backend === "local" ? "files-local-download" : "files-download",
      );
      const files = new Files(authority, store, downloads, options.identity);
      return {
        routes: (app) => files.routes(app, guards),
        discover: (principal) => files.discover(principal),
        close: async () => {
          await store.close();
        },
      };
    },
  };
}
