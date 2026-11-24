import { z } from "zod";
import { invalidResponse } from "./cube.ts";

const header = [
  "title",
  "code",
  "type",
  "last update of data",
  "last table structure change",
  "data start",
  "data end",
  "values",
];
const kind = z.enum(["dataset", "table"]);
export const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(150),
  kind: kind.optional(),
  lang: z.enum(["en", "de", "fr"]).default("en"),
  offset: z.int().nonnegative().max(100000).default(0),
  limit: z.int().min(1).max(100).default(25),
});
export const searchOutput = z.object({
  matches: z.array(
    z.object({
      title: z.string(),
      code: z.string(),
      kind,
      dataUpdated: z.string().nullable(),
      structureUpdated: z.string().nullable(),
      firstPeriod: z.string().nullable(),
      lastPeriod: z.string().nullable(),
      values: z.int().nonnegative().nullable(),
    }),
  ),
  total: z.int().nonnegative(),
  nextOffset: z.int().nullable(),
});
function fields(line: string): string[] {
  const result: string[] = [];
  const field = /(?:"((?:[^"]|"")*)"|([^"\t]*))\t/gy;
  const source = line + "\t";
  while (field.lastIndex < source.length) {
    const match = field.exec(source);
    if (!match) return invalidResponse();
    result.push((match[1]?.replaceAll('""', '"') ?? match[2]!).trim());
  }
  if (result.length !== header.length) return invalidResponse();
  return result;
}
export function searchCatalogue(text: string, query: z.output<typeof searchInput>) {
  const lines = text.trimStart().split(/\r?\n/);
  if (fields(lines.shift() ?? "").some((v, i) => v !== header[i])) return invalidResponse();
  const seen = new Set<string>();
  const matches: z.output<typeof searchOutput>["matches"] = [];
  let total = 0;
  const terms = query.query.toLocaleLowerCase(query.lang).split(/\s+/);
  for (const line of lines) {
    if (!line) continue;
    const [title, code, type, updated, structure, first, last, count] = fields(line);
    if (type === "folder") continue;
    if (!code || !title || (type !== "dataset" && type !== "table")) return invalidResponse();
    if (seen.has(code) || (query.kind && query.kind !== type)) continue;
    const content = (title + " " + code).toLocaleLowerCase(query.lang);
    if (!terms.every((term) => content.includes(term))) continue;
    seen.add(code);
    if (total++ < query.offset || matches.length >= query.limit) continue;
    const values = count ? Number(count) : null;
    if (count && (!/^\d+$/.test(count) || !Number.isSafeInteger(values))) return invalidResponse();
    matches.push({
      title,
      code,
      kind: type,
      dataUpdated: updated || null,
      structureUpdated: structure || null,
      firstPeriod: first || null,
      lastPeriod: last || null,
      values,
    });
  }
  const next = query.offset + matches.length;
  return { matches, total, nextOffset: next < total ? next : null };
}
