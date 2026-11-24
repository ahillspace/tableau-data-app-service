import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";

const code = z.string().min(1);
const category = z.object({
  index: z.union([z.array(code), z.record(code, z.int().nonnegative())]).optional(),
  label: z.record(code, z.string()).optional(),
});
const cells = <T extends z.ZodType>(item: T) =>
  z.union([z.array(item), z.record(z.string(), item)]);
const cube = z.object({
  version: z.literal("2.0"),
  class: z.literal("dataset"),
  label: z.string(),
  source: z.string().optional(),
  updated: z.string().optional(),
  id: z.array(code).min(1),
  size: z.array(z.int().nonnegative()),
  dimension: z.record(code, z.object({ label: z.string().optional(), category })),
  value: cells(z.number().nullable()),
  status: z.union([z.string(), cells(z.string().nullable())]).optional(),
});
const dimension = z.object({
  id: code,
  label: z.string(),
  categories: z.array(z.object({ code, label: z.string() })),
});
export const metadataSchema = z.object({
  dataset: code,
  label: z.string(),
  source: z.string().nullable(),
  updated: z.string().nullable(),
  dimensions: z.array(dimension),
  cellCount: z.int().nonnegative(),
});
export const rowsSchema = metadataSchema.extend({
  rows: z.array(
    z.object({
      coordinates: z.record(code, code),
      value: z.number().nullable(),
      status: z.string().nullable(),
    }),
  ),
});
export function invalidResponse(): never {
  throw new ServiceError(
    502,
    "eurostat-invalid-response",
    "Eurostat returned an inconsistent statistical response",
    { upstream: "may-have-been-sent" },
  );
}
/** JSON-stat's last dimension varies fastest. Positions are significant even when values are sparse. */
export function decodeCube(raw: unknown, dataset: string) {
  const parsed = cube.safeParse(raw);
  if (!parsed.success) return invalidResponse();
  const data = parsed.data;
  if (data.size.length !== data.id.length || new Set(data.id).size !== data.id.length)
    return invalidResponse();
  const dimensions = data.id.map((id, i) => {
    const dim = data.dimension[id];
    if (!Object.hasOwn(data.dimension, id) || !dim) return invalidResponse();
    const { index, label = {} } = dim.category;
    const size = data.size[i]!;
    let codes: string[];
    if (Array.isArray(index)) codes = index;
    else if (index) {
      const positions = Object.entries(index).sort((a, b) => a[1] - b[1]);
      if (positions.some(([, position], i) => position !== i)) return invalidResponse();
      codes = positions.map(([k]) => k);
    } else {
      if (size !== 1) return invalidResponse();
      codes = Object.keys(label);
    }
    if (codes.length !== size || new Set(codes).size !== size) return invalidResponse();
    return {
      id,
      label: dim.label ?? id,
      categories: codes.map((code) => ({
        code,
        label: Object.hasOwn(label, code) ? label[code]! : code,
      })),
    };
  });
  const cellCount = data.size.reduce((total, n) => total * n, 1);
  if (!Number.isSafeInteger(cellCount)) return invalidResponse();
  for (const field of [data.value, data.status]) {
    if (field === undefined || typeof field === "string") continue;
    if (Array.isArray(field)) {
      if (field.length !== cellCount) return invalidResponse();
    } else if (
      Object.keys(field).some((key) => !/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= cellCount)
    )
      return invalidResponse();
  }
  const metadata = {
    dataset,
    label: data.label,
    source: data.source ?? null,
    updated: data.updated ?? null,
    dimensions,
    cellCount,
  };
  return { data, metadata };
}
function cellAt<T>(cells: T[] | Record<string, T> | undefined, index: number) {
  return (Array.isArray(cells) ? cells[index] : cells?.[String(index)]) ?? null;
}
export function observations(result: ReturnType<typeof decodeCube>) {
  const { data, metadata } = result;
  if (metadata.cellCount > 5000)
    throw new ServiceError(
      422,
      "eurostat-query-too-large",
      "Narrow the filters to at most 5,000 observation cells",
      { upstream: "may-have-been-sent" },
    );
  const rows = Array.from({ length: metadata.cellCount }, (_, index) => {
    let remaining = index;
    const coordinates: [string, string][] = new Array(metadata.dimensions.length);
    for (let i = metadata.dimensions.length - 1; i >= 0; i--) {
      const dim = metadata.dimensions[i]!;
      coordinates[i] = [dim.id, dim.categories[remaining % dim.categories.length]!.code];
      remaining = Math.floor(remaining / dim.categories.length);
    }
    return {
      coordinates: Object.fromEntries(coordinates),
      value: cellAt(data.value, index),
      status: (typeof data.status === "string" ? data.status : cellAt(data.status, index)) ?? null,
    };
  });
  return { ...metadata, rows };
}
