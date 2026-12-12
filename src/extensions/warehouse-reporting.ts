import { z } from "zod";
import { ServiceError } from "../platform/errors.ts";
export const warehouseIdentifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export const warehouseReport = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    relation: z.array(warehouseIdentifier).min(1).max(5),
    columns: z.array(warehouseIdentifier).min(1).max(50),
    parameters: z
      .array(
        z.strictObject({
          name: warehouseIdentifier,
          column: warehouseIdentifier,
          type: z.enum(["string", "number", "boolean"]),
        }),
      )
      .max(10)
      .default([]),
    maxRows: z.number().int().min(1).max(10000).default(1000),
  })
  .refine(
    (v) =>
      new Set(v.columns).size === v.columns.length &&
      new Set(v.parameters.map((p) => p.name)).size === v.parameters.length,
    "Column/parameter names must be unique",
  );
export const warehouseScalar = z.union([
  z
    .string()
    .max(4096)
    .refine((v) => !v.includes("\0"), "NUL is not supported"),
  z
    .number()
    .finite()
    .refine(
      (value) => !Number.isInteger(value) || Number.isSafeInteger(value),
      "Use an exact string for integers outside safe JSON number precision",
    ),
  z.boolean(),
]);
export const warehouseSubmit = z.strictObject({
  reportId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  parameters: z.record(z.string(), warehouseScalar).default({}),
});
export const warehouseReports = z
  .array(warehouseReport)
  .max(100)
  .default([])
  .refine((v) => new Set(v.map((r) => r.id)).size === v.length, "Report IDs must be unique");
export function warehouseBase(suffix: string) {
  return z.string().refine((v) => {
    try {
      const u = new URL(v);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        !u.hostname.includes("*") &&
        u.href === v &&
        u.pathname.endsWith(suffix) &&
        /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(u.pathname)
      );
    } catch {
      return false;
    }
  }, `Use one exact HTTPS API base ending in ${suffix}`);
}
export function selectReport(reports: z.output<typeof warehouseReports>, id: string) {
  const report = reports.find((r) => r.id === id);
  if (!report)
    throw new ServiceError(
      400,
      "warehouse-report-not-allowed",
      "Select an operator-defined reporting statement",
    );
  return report;
}
export function buildWarehouseSelect(
  report: z.output<typeof warehouseReport>,
  params: Record<string, z.output<typeof warehouseScalar>>,
) {
  if (
    Object.keys(params).length !== report.parameters.length ||
    report.parameters.some(
      (p) => typeof params[p.name] !== p.type || !warehouseScalar.safeParse(params[p.name]).success,
    )
  )
    throw new ServiceError(
      400,
      "warehouse-parameters-invalid",
      "Supply exactly the named report parameters with their declared types",
    );
  const quote = (v: string) => `"${v}"`;
  const literal = (v: z.output<typeof warehouseScalar>) =>
    typeof v === "string"
      ? `'${v.replaceAll("'", "''")}'`
      : typeof v === "boolean"
        ? v
          ? "TRUE"
          : "FALSE"
        : String(v);
  const where = report.parameters
    .map((p) => `${quote(p.column)} = ${literal(params[p.name]!)}`)
    .join(" AND ");
  return `SELECT ${report.columns.map(quote).join(", ")} FROM ${report.relation.map(quote).join(".")}${where ? ` WHERE ${where}` : ""} LIMIT ${report.maxRows}`;
}
