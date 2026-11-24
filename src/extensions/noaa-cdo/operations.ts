import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://www.ncei.noaa.gov/cdo-web/api/v2";
const identifier = z.string().regex(/^[A-Za-z0-9_:-]{1,100}$/);
const page = {
  limit: z.int().min(1).max(1000).default(100),
  offset: z.int().min(1).max(1000000).default(1),
};
const dataset = z.enum(["GHCND", "GSOM", "GSOY"]);
const catalog = z.object({
  id: z.string(),
  name: z.string(),
  mindate: z.string().optional(),
  maxdate: z.string().optional(),
  datacoverage: z.number().optional(),
});
const metadata = z.object({
  resultset: z.object({
    offset: z.int().nonnegative(),
    count: z.int().nonnegative(),
    limit: z.int().positive(),
  }),
});
function op<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  row: O;
  example: z.JSONType;
  path: string;
  query(i: z.output<I>): URLSearchParams;
}) {
  const output = z.object({
    results: z.array(c.row).max(1000),
    metadata,
    nextOffset: z.int().nullable(),
  });
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read one bounded NOAA CDO v2 catalog or climate-data page with provider coverage and quality flags retained.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["header"],
      connection: true,
      apiHosts: [host],
    },
    options: z.strictObject({}),
    input: c.input,
    output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(ctx) {
      const i = ctx.input as { limit: number; offset: number };
      const q = c.query(ctx.input);
      q.set("limit", String(i.limit));
      q.set("offset", String(i.offset));
      const raw = await readProviderJson(
        await ctx.upstream.request({ host, path: `${c.path}?${q}`, method: "GET" }),
      );
      const p = z.object({ results: z.array(c.row).max(1000), metadata }).safeParse(raw);
      if (
        !p.success ||
        p.data.results.length > i.limit ||
        p.data.metadata.resultset.offset !== i.offset ||
        p.data.metadata.resultset.limit !== i.limit
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected NOAA CDO page or unavailable metadata",
          { upstream: "may-have-been-sent" },
        );
      if (
        p.data.results.length > 0 &&
        p.data.metadata.resultset.count < i.offset + p.data.results.length - 1
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Inconsistent NOAA CDO record count",
          { upstream: "may-have-been-sent" },
        );
      if (c.name === "noaa-cdo.data.query") {
        const input = ctx.input as {
          stationId: string;
          datatypeIds: string[];
          startDate: string;
          endDate: string;
        };
        const rows = p.data.results as { station: string; datatype: string; date: string }[];
        if (
          rows.some(
            (r) =>
              r.station !== input.stationId ||
              !input.datatypeIds.includes(r.datatype) ||
              r.date.slice(0, 10) < input.startDate ||
              r.date.slice(0, 10) > input.endDate,
          )
        )
          throw new ServiceError(
            502,
            "provider-invalid-response",
            "NOAA CDO returned data outside the selected station/type/window",
            { upstream: "may-have-been-sent" },
          );
      }
      const next = i.offset + p.data.results.length;
      return {
        ...p.data,
        nextOffset:
          p.data.results.length > 0 && next <= p.data.metadata.resultset.count ? next : null,
      } as z.input<typeof output>;
    },
  });
}
export const noaacdoProvider: ProviderPackage = {
  id: "noaa-cdo",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    op({
      name: "noaa-cdo.datasets.list",
      input: z.strictObject(page),
      row: catalog,
      example: { limit: 20 },
      path: "/datasets",
      query: () => new URLSearchParams({ sortfield: "id", sortorder: "asc" }),
    }),
    op({
      name: "noaa-cdo.datatypes.list",
      input: z.strictObject({ ...page, datasetId: dataset }),
      row: catalog,
      example: { datasetId: "GHCND", limit: 100 },
      path: "/datatypes",
      query: (i) =>
        new URLSearchParams({ datasetid: i.datasetId, sortfield: "id", sortorder: "asc" }),
    }),
    op({
      name: "noaa-cdo.stations.list",
      input: z.strictObject({ ...page, datasetId: dataset, locationId: identifier }),
      row: catalog.extend({
        latitude: z.number(),
        longitude: z.number(),
        elevation: z.number().optional(),
        elevationUnit: z.string().optional(),
      }),
      example: { datasetId: "GHCND", locationId: "FIPS:37", limit: 20 },
      path: "/stations",
      query: (i) =>
        new URLSearchParams({
          datasetid: i.datasetId,
          locationid: i.locationId,
          sortfield: "id",
          sortorder: "asc",
        }),
    }),
    op({
      name: "noaa-cdo.data.query",
      input: z
        .strictObject({
          ...page,
          datasetId: dataset,
          stationId: identifier,
          datatypeIds: z.array(identifier).min(1).max(10),
          startDate: z.iso.date(),
          endDate: z.iso.date(),
          units: z.enum(["metric", "standard"]),
        })
        .refine((i) => {
          const d = Date.parse(i.endDate) - Date.parse(i.startDate);
          return d >= 0 && d < 366 * 86400000;
        }),
      row: z.object({
        date: z.string(),
        datatype: z.string(),
        station: z.string(),
        attributes: z.string(),
        value: z.number(),
      }),
      example: {
        datasetId: "GHCND",
        stationId: "GHCND:USW00094728",
        datatypeIds: ["TMAX", "PRCP"],
        startDate: "2025-01-01",
        endDate: "2025-01-07",
        units: "metric",
        limit: 100,
      },
      path: "/data",
      query: (i) => {
        const q = new URLSearchParams({
          datasetid: i.datasetId,
          stationid: i.stationId,
          startdate: i.startDate,
          enddate: i.endDate,
          units: i.units,
          includemetadata: "true",
        });
        i.datatypeIds.forEach((d) => q.append("datatypeid", d));
        return q;
      },
    }),
  ],
};
