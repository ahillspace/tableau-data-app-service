import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const apiBase = z
  .url({ abort: true })
  .max(2048)
  .refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      u.pathname === "/api/v1"
    );
  }, "Use one exact HTTPS origin with /api/v1 and no query or credentials");
const options = z.strictObject({
  apiBase,
  databaseSchemaId: z.uuid(),
  databaseSchemaFqn: z.string().min(1).max(1024),
});
const column = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  dataType: z.string(),
  arrayDataType: z.string().optional(),
  dataLength: z.int().optional(),
  precision: z.int().optional(),
  scale: z.int().optional(),
  dataTypeDisplay: z.string().optional(),
  constraint: z.string().optional(),
  ordinalPosition: z.int().optional(),
});
const table = z.object({
  id: z.uuid(),
  name: z.string(),
  displayName: z.string().optional(),
  fullyQualifiedName: z.string(),
  tableType: z.string().optional(),
  version: z.number().finite().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  deleted: z.literal(false).optional(),
  databaseSchema: z.object({
    id: z.uuid(),
    type: z.literal("databaseSchema"),
    fullyQualifiedName: z.string(),
  }),
  columns: z.array(column).max(1000),
});
const continuation = z.strictObject({
  after: z.string().min(1).max(8192),
  databaseSchemaId: z.uuid(),
  databaseSchemaFqn: z.string(),
  limit: z.int().min(1).max(100),
});
const input = z.strictObject({
  limit: z.int().min(1).max(100).default(25),
  cursor: continuation.optional(),
});
function invalid() {
  return new ServiceError(
    502,
    "openmetadata-invalid-response",
    "OpenMetadata returned invalid or out-of-bound catalog metadata",
    { upstream: "may-have-been-sent" },
  );
}
function project(v: unknown, o: z.output<typeof options>) {
  const p = table.safeParse(v);
  if (
    !p.success ||
    p.data.databaseSchema.id !== o.databaseSchemaId ||
    p.data.databaseSchema.fullyQualifiedName !== o.databaseSchemaFqn
  )
    throw invalid();
  return p.data;
}
async function read(c: ProviderContext, o: z.output<typeof options>, path: string) {
  return readProviderJson(
    await c.upstream.request({
      host: o.apiBase,
      path,
      method: "GET",
      headers: [["accept", "application/json"]],
    }),
    "OpenMetadata",
  );
}
const common = {
  contractMajor: 1,
  requirements: { authentication: ["static"], credentialPlacements: ["bearer"], connection: true },
  errors: [
    "openmetadata-http-error",
    "openmetadata-rate-limited",
    "openmetadata-invalid-response",
    "openmetadata-response-too-large",
    "openmetadata-invalid-cursor",
  ],
} as const;
export const openmetadataProvider: ProviderPackage = {
  id: "openmetadata",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      ...common,
      name: "openmetadata.tables.list",
      description:
        "Read one bounded catalog table/column page in an exact operator-bound database schema; no sample rows, profiles or owners",
      options,
      input,
      example: { limit: 25 },
      output: z.object({
        data: z.array(table).max(100),
        total: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        next: continuation.nullable(),
      }),
      async run(c) {
        const token = c.input.cursor;
        if (
          token &&
          (token.databaseSchemaId !== c.options.databaseSchemaId ||
            token.databaseSchemaFqn !== c.options.databaseSchemaFqn ||
            token.limit !== c.input.limit)
        )
          throw new ServiceError(
            400,
            "openmetadata-invalid-cursor",
            "Use the cursor with its original database schema and page limit",
          );
        const params = new URLSearchParams({
          databaseSchema: c.options.databaseSchemaFqn,
          limit: String(c.input.limit),
          include: "non-deleted",
          fields: "columns",
        });
        if (token) params.set("after", token.after);
        const parsed = z
          .object({
            data: z.array(z.unknown()).max(c.input.limit),
            paging: z.object({
              total: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
              after: z.string().max(8192).optional(),
            }),
          })
          .safeParse(await read(c, c.options, "/tables?" + params));
        if (!parsed.success) throw invalid();
        const after = parsed.data.paging.after;
        if (after && after === token?.after) throw invalid();
        return {
          data: parsed.data.data.map((t) => project(t, c.options)),
          total: parsed.data.paging.total,
          next: after
            ? {
                after,
                databaseSchemaId: c.options.databaseSchemaId,
                databaseSchemaFqn: c.options.databaseSchemaFqn,
                limit: c.input.limit,
              }
            : null,
        };
      },
    }),
    defineOperation({
      ...common,
      name: "openmetadata.table.get",
      description:
        "Read metadata and top-level column definitions for one fixed table and database schema; no table data",
      options: options.extend({ tableId: z.uuid() }),
      input: z.strictObject({}),
      example: {},
      output: table,
      async run(c) {
        const p = project(
          await read(
            c,
            c.options,
            `/tables/${c.options.tableId}?include=non-deleted&fields=columns`,
          ),
          c.options,
        );
        if (p.id !== c.options.tableId) throw invalid();
        return p;
      },
    }),
  ],
};
