import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const uuid = z.uuid();
const token = z.string().min(1).max(8192);
const options = z.strictObject({
  workspaceId: uuid,
  lakehouseId: uuid.optional(),
  rootFolderId: uuid.optional(),
  itemType: z
    .enum([
      "Lakehouse",
      "Warehouse",
      "Notebook",
      "SemanticModel",
      "Report",
      "DataPipeline",
      "SQLDatabase",
      "SQLEndpoint",
      "Eventhouse",
      "KQLDatabase",
      "Dashboard",
    ])
    .optional(),
});
const workspace = z.object({
  id: uuid,
  displayName: z.string(),
  type: z.string().optional(),
  capacityId: uuid.nullable().optional(),
});
const item = z.object({
  id: uuid,
  displayName: z.string(),
  type: z.string(),
  workspaceId: uuid.optional(),
  folderId: uuid.nullable().optional(),
});
const lakehouse = item.extend({
  properties: z
    .object({
      sqlEndpointProperties: z
        .object({ id: z.string().optional(), provisioningStatus: z.string().optional() })
        .optional(),
    })
    .optional(),
});
function operation(
  name: "workspaces.list" | "workspaces.get" | "items.list" | "lakehouses.list" | "lakehouses.get",
) {
  const list = name.endsWith("list"),
    row = name.startsWith("workspaces")
      ? workspace
      : name.startsWith("lakehouses")
        ? lakehouse
        : item;
  const input = list ? z.strictObject({ continuationToken: token.optional() }) : z.strictObject({});
  const page = z.object({ value: z.array(row).max(1000), continuationToken: token.optional() });
  return defineOperation({
    name: `microsoft-fabric.${name}`,
    contractMajor: 1,
    description:
      "Read one approved Fabric workspace's inventory metadata without item definitions, credentials, OneLake URLs or job execution.",
    requirements: {
      apiHosts: ["https://api.fabric.microsoft.com/v1"],
      authentication: ["client_credentials"],
      credentialPlacements: ["bearer"],
      ownership: ["shared"],
      connection: true,
    },
    input,
    options: options.refine(
      (v) => name !== "lakehouses.get" || !!v.lakehouseId,
      "Bind a lakehouse ID",
    ),
    output: z.object({
      httpStatus: z.number().int(),
      result: z.union([row, page]),
      scannedCount: z.number().int().nullable(),
    }),
    example: {},
    async run({ input, options, upstream }) {
      const v = input as { continuationToken?: string };
      const q = new URLSearchParams();
      if (v.continuationToken) q.set("continuationToken", v.continuationToken);
      let path = "/workspaces";
      if (name !== "workspaces.list") path += `/${options.workspaceId}`;
      if (name.startsWith("items")) path += "/items";
      if (name.startsWith("lakehouses"))
        path += `/lakehouses${name === "lakehouses.get" ? `/${options.lakehouseId}` : ""}`;
      if (name === "items.list" || name === "lakehouses.list") {
        q.set("recursive", "true");
        if (options.rootFolderId) q.set("rootFolderId", options.rootFolderId);
      }
      if (name === "items.list" && options.itemType) q.set("type", options.itemType);
      const response = await upstream.request({
        host: "https://api.fabric.microsoft.com/v1",
        path: `${path}${q.size ? `?${q}` : ""}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "MicrosoftFabric");
      if (list) {
        if (
          raw &&
          typeof raw === "object" &&
          "continuationUri" in raw &&
          raw.continuationUri &&
          !("continuationToken" in raw && raw.continuationToken)
        )
          throw new ServiceError(
            502,
            "microsoft-fabric-invalid-response",
            "Fabric omitted the token for its continuation",
            { upstream: "may-have-been-sent" },
          );
        const parsed = page.safeParse(raw);
        if (!parsed.success)
          throw new ServiceError(
            502,
            "microsoft-fabric-invalid-response",
            "Fabric returned unexpected bounded inventory",
            { upstream: "may-have-been-sent" },
          );
        const r = parsed.data,
          scannedCount = r.value.length;
        if (r.continuationToken && r.continuationToken === v.continuationToken)
          throw new ServiceError(
            502,
            "microsoft-fabric-nonadvancing-page",
            "Fabric repeated its continuation token",
            { upstream: "may-have-been-sent" },
          );
        if (name === "workspaces.list")
          r.value = r.value.filter((w) => w.id.toLowerCase() === options.workspaceId.toLowerCase());
        else if (
          r.value.some(
            (i) =>
              ("workspaceId" in i &&
                i.workspaceId?.toLowerCase() !== options.workspaceId.toLowerCase()) ||
              (name === "items.list" && options.itemType && i.type !== options.itemType),
          )
        )
          throw new ServiceError(
            502,
            "microsoft-fabric-binding-mismatch",
            "Fabric returned another workspace or item type",
            { upstream: "may-have-been-sent" },
          );
        return { httpStatus: response.status, result: r, scannedCount };
      }
      const parsed = row.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.id.toLowerCase() !==
          (name === "workspaces.get" ? options.workspaceId : options.lakehouseId)?.toLowerCase() ||
        (name === "lakehouses.get" &&
          "workspaceId" in parsed.data &&
          parsed.data.workspaceId?.toLowerCase() !== options.workspaceId.toLowerCase())
      )
        throw new ServiceError(
          502,
          "microsoft-fabric-invalid-response",
          "Fabric returned another resource or malformed metadata",
          { upstream: "may-have-been-sent" },
        );
      return { httpStatus: response.status, result: parsed.data, scannedCount: null };
    },
  });
}
export const microsoftFabricProvider: ProviderPackage = {
  id: "microsoft-fabric",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("workspaces.list"),
    operation("workspaces.get"),
    operation("items.list"),
    operation("lakehouses.list"),
    operation("lakehouses.get"),
  ],
};
