import { z } from "zod";
import { googleOperation, queryString } from "./rest.ts";

const host = "https://www.googleapis.com/drive/v3";
const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const token = z.string().min(1).max(8192);
const sample = { fileId: "example_file" };
const file = z.object({
  id: z.string(),
  name: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.string().optional(),
  description: z.string().optional(),
  driveId: z.string().optional(),
  parents: z.array(z.string()).optional(),
  modifiedTime: z.string().optional(),
  createdTime: z.string().optional(),
  trashed: z.boolean().optional(),
  starred: z.boolean().optional(),
  version: z.string().optional(),
  md5Checksum: z.string().optional(),
});
const fileFields = Object.keys(file.shape).join(",");
const drive = z.object({
  id: z.string(),
  name: z.string(),
  createdTime: z.string().optional(),
  hidden: z.boolean().optional(),
});
const list = { pageToken: token.optional(), pageSize: z.int().min(1).max(100).default(100) };
const changes = z
  .object({
    nextPageToken: z.string().optional(),
    newStartPageToken: z.string().optional(),
    changes: z
      .array(
        z.object({
          changeType: z.string(),
          time: z.string().optional(),
          removed: z.boolean().optional(),
          fileId: z.string().optional(),
          driveId: z.string().optional(),
          file: file.optional(),
          drive: drive.optional(),
        }),
      )
      .optional(),
  })
  .refine(
    (r) => Boolean(r.nextPageToken || r.newStartPageToken),
    "A continuation or new checkpoint is required",
  );
export const driveOperations = [
  googleOperation(
    host,
    "drive.files.list",
    "List one page of file metadata with optional Drive query and shared-drive selector.",
    z.strictObject({
      ...list,
      driveId: id.optional(),
      q: z.string().min(1).max(8192).optional(),
      orderBy: z.string().min(1).max(255).optional(),
    }),
    z.object({
      files: z.array(file).optional(),
      nextPageToken: z.string().optional(),
      incompleteSearch: z.boolean().optional(),
    }),
    { q: "trashed = false", pageSize: 50 },
    ({ driveId, ...options }) => ({
      path:
        "/files" +
        queryString({
          ...options,
          driveId,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
          corpora: driveId ? "drive" : "user",
          fields: `files(${fileFields}),nextPageToken,incompleteSearch`,
        }),
    }),
  ),
  googleOperation(
    host,
    "drive.files.get",
    "Read a file's metadata without downloading content.",
    z.strictObject({ fileId: id }),
    file,
    sample,
    ({ fileId }) => ({
      path: "/files/" + fileId + queryString({ supportsAllDrives: true, fields: fileFields }),
    }),
  ),
  googleOperation(
    host,
    "drive.drives.list",
    "List the connected user's available shared drives; requires drive.readonly (or drive), beyond the metadata-only template. Add the scope and reconnect for renewed consent.",
    z.strictObject({ ...list, q: z.string().min(1).max(4096).optional() }),
    z.object({ drives: z.array(drive).optional(), nextPageToken: z.string().optional() }),
    {},
    (options) => ({
      path:
        "/drives" +
        queryString({ ...options, fields: "drives(id,name,createdTime,hidden),nextPageToken" }),
    }),
  ),
  googleOperation(
    host,
    "drive.changes.start",
    "Obtain a change-feed checkpoint for a user or shared drive.",
    z.strictObject({ driveId: id.optional() }),
    z.object({ startPageToken: token }),
    {},
    ({ driveId }) => ({
      path: "/changes/startPageToken" + queryString({ driveId, supportsAllDrives: true }),
    }),
  ),
  googleOperation(
    host,
    "drive.changes.list",
    "Read a change-feed page with removals, file metadata and the next checkpoint.",
    z.strictObject({ pageToken: token, pageSize: list.pageSize, driveId: id.optional() }),
    changes,
    { pageToken: "example-cursor" },
    (options) => ({
      path:
        "/changes" +
        queryString({
          ...options,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
          includeRemoved: true,
          fields: `changes(changeType,time,removed,fileId,driveId,file(${fileFields}),drive(id,name,createdTime,hidden)),nextPageToken,newStartPageToken`,
        }),
    }),
  ),
];
