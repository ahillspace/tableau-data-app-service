import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://www.fema.gov/api/open";
const page = {
  top: z.int().min(1).max(1000).default(100),
  skip: z.int().nonnegative().max(1000000).default(0),
};
const metadata = z.object({
  skip: z.int().nonnegative(),
  top: z.int().positive(),
  count: z.int().nonnegative(),
  rundate: z.string(),
  entityname: z.string(),
  version: z.string(),
});
const declaration = z.object({
  id: z.string(),
  disasterNumber: z.int(),
  state: z.string(),
  declarationType: z.string(),
  declarationDate: z.string(),
  declarationTitle: z.string(),
  incidentType: z.string(),
  incidentBeginDate: z.string().nullable(),
  incidentEndDate: z.string().nullable(),
  designatedArea: z.string(),
  fipsStateCode: z.string(),
  fipsCountyCode: z.string(),
  ihProgramDeclared: z.boolean(),
  iaProgramDeclared: z.boolean(),
  paProgramDeclared: z.boolean(),
  hmProgramDeclared: z.boolean(),
  lastRefresh: z.string().optional(),
});
const project = z.object({
  disasterNumber: z.int(),
  pwNumber: z.int(),
  gmProjectId: z.int(),
  damageCategoryCode: z.string(),
  damageCategoryDescrip: z.string(),
  projectStatus: z.string(),
  projectProcessStep: z.string(),
  projectSize: z.string(),
  stateAbbreviation: z.string(),
  county: z.string(),
  projectAmount: z.number().nullable(),
  federalShareObligated: z.number().nullable(),
  totalObligated: z.number().nullable(),
  mitigationAmount: z.number().nullable(),
  firstObligationDate: z.string().nullable(),
  lastObligationDate: z.string().nullable(),
  lastRefresh: z.string(),
});
function op<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  input: I;
  row: O;
  entity: string;
  fields: string;
  order: string;
  example: z.JSONType;
  filter(i: z.output<I>): string;
}) {
  const output = z.object({
    metadata,
    results: z.array(c.row).max(1000),
    nextSkip: z.int().nullable(),
  });
  return defineOperation({
    name: c.name,
    contractMajor: 1,
    description:
      "Read one bounded OpenFEMA public reporting page with explicit filters/counts, compact non-personal fields and no URL following.",
    requirements: { authentication: ["none"], connection: false, apiHosts: [host] },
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
      const i = ctx.input as { top: number; skip: number };
      const q = new URLSearchParams({
        $filter: c.filter(ctx.input),
        $select: c.fields,
        $orderby: c.order,
        $top: String(i.top),
        $skip: String(i.skip),
        $inlinecount: "allpages",
        $format: "json",
      });
      const raw = await readProviderJson(
        await ctx.upstream.request({ host, path: `/v2/${c.entity}?${q}`, method: "GET" }),
      );
      const p = z.object({ metadata, [c.entity]: z.array(c.row).max(1000) }).safeParse(raw);
      if (!p.success)
        throw new ServiceError(502, "provider-invalid-response", "Unexpected OpenFEMA page", {
          upstream: "may-have-been-sent",
        });
      const m = p.data.metadata as z.output<typeof metadata>;
      const results = p.data[c.entity] as z.output<O>[];
      if (
        !Array.isArray(results) ||
        results.length > i.top ||
        m.skip !== i.skip ||
        m.top !== i.top ||
        m.entityname !== c.entity ||
        m.version !== "v2"
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Unexpected OpenFEMA paging context",
          { upstream: "may-have-been-sent" },
        );
      const next = i.skip + results.length;
      return {
        metadata: m,
        results,
        nextSkip: results.length > 0 && next < m.count ? next : null,
      } as z.input<typeof output>;
    },
  });
}
export const openfemaProvider: ProviderPackage = {
  id: "openfema",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    op({
      name: "openfema.declarations.query",
      input: z
        .strictObject({
          ...page,
          fromDate: z.iso.date(),
          beforeDate: z.iso.date(),
          state: z
            .string()
            .regex(/^[A-Z]{2}$/)
            .optional(),
        })
        .refine((i) => {
          const d = Date.parse(i.beforeDate) - Date.parse(i.fromDate);
          return d > 0 && d <= 366 * 86400000;
        }),
      row: declaration,
      entity: "DisasterDeclarationsSummaries",
      fields: Object.keys(declaration.shape).join(","),
      order: "declarationDate,disasterNumber,id",
      example: { fromDate: "2025-01-01", beforeDate: "2025-02-01", top: 1 },
      filter: (i) =>
        `declarationDate ge '${i.fromDate}' and declarationDate lt '${i.beforeDate}'${i.state ? ` and state eq '${i.state}'` : ""}`,
    }),
    op({
      name: "openfema.assistance.projects",
      input: z.strictObject({ ...page, disasterNumber: z.int().positive().max(99999) }),
      row: project,
      entity: "PublicAssistanceFundedProjectsDetails",
      fields: Object.keys(project.shape).join(","),
      order: "gmProjectId,pwNumber",
      example: { disasterNumber: 4853, top: 1 },
      filter: (i) => `disasterNumber eq ${i.disasterNumber}`,
    }),
  ],
};
