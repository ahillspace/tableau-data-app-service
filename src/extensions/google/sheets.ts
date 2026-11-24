import { z } from "zod";
import { googleOperation, queryString, sheets } from "./rest.ts";

const spreadsheetId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const range = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value !== "." && value !== "..");
const cell = z.union([z.string(), z.boolean(), z.number()]);
const dimension = z.enum(["ROWS", "COLUMNS"]);
const valueRange = z
  .object({
    range: z.string(),
    majorDimension: dimension.optional(),
    values: z.array(z.array(cell)).optional(),
  })
  .catchall(z.json());
const readOptions = {
  majorDimension: dimension.optional(),
  valueRenderOption: z.enum(["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"]).optional(),
  dateTimeRenderOption: z.enum(["SERIAL_NUMBER", "FORMATTED_STRING"]).optional(),
};
const values = z.array(z.array(cell.nullable()).min(1).max(1000)).min(1).max(1000);
const writeData = { range, majorDimension: dimension.default("ROWS"), values };
const writeOptions = {
  valueInputOption: z.enum(["RAW", "USER_ENTERED"]).default("RAW"),
  includeValuesInResponse: z.boolean().optional(),
};
const updated = z
  .object({
    spreadsheetId: z.string(),
    updatedRange: z.string(),
    updatedRows: z.int().optional(),
    updatedColumns: z.int().optional(),
    updatedCells: z.int().optional(),
    updatedData: valueRange.optional(),
  })
  .catchall(z.json());
const example = { spreadsheetId: "EXAMPLE_SHEET_ID", range: "Quarterly!A2:C10" };
const readPath = (id: string, a1: string) => `/${id}/values/${encodeURIComponent(a1)}`;

export const sheetOperations = [
  googleOperation(
    sheets,
    "sheets.spreadsheets.get",
    "Read spreadsheet metadata, tab IDs and grid dimensions.",
    z.strictObject({ spreadsheetId }),
    z
      .object({
        spreadsheetId: z.string(),
        properties: z.object({ title: z.string() }).catchall(z.json()),
        sheets: z
          .array(
            z.object({
              properties: z
                .object({ sheetId: z.int().optional(), title: z.string() })
                .catchall(z.json()),
            }),
          )
          .optional(),
      })
      .catchall(z.json()),
    { spreadsheetId: example.spreadsheetId },
    ({ spreadsheetId: id }) => ({
      path: `/${id}${queryString({ fields: "spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),sheets(properties(sheetId,title,index,sheetType,gridProperties))" })}`,
    }),
  ),
  googleOperation(
    sheets,
    "sheets.values.get",
    "Read values from an A1 or named range.",
    z.strictObject({ spreadsheetId, range, ...readOptions }),
    valueRange,
    example,
    ({ spreadsheetId: id, range, ...options }) => ({
      path: readPath(id, range) + queryString(options),
    }),
  ),
  googleOperation(
    sheets,
    "sheets.values.batch-get",
    "Read up to 100 ranges in request order.",
    z.strictObject({ spreadsheetId, ranges: z.array(range).min(1).max(100), ...readOptions }),
    z.object({ spreadsheetId: z.string(), valueRanges: z.array(valueRange) }),
    { spreadsheetId: example.spreadsheetId, ranges: [example.range, "Summary!A1:B3"] },
    ({ spreadsheetId: id, ...options }) => ({
      path: `/${id}/values:batchGet${queryString(options)}`,
    }),
  ),
  googleOperation(
    sheets,
    "sheets.values.update",
    "Set cell values in a range with RAW input by default.",
    z.strictObject({ spreadsheetId, ...writeData, ...writeOptions }),
    updated,
    { ...example, values: [["Revenue", 120]] },
    ({ spreadsheetId: id, range, values, majorDimension, ...options }) => ({
      method: "PUT",
      path: readPath(id, range) + queryString(options),
      body: { values, majorDimension },
    }),
  ),
  googleOperation(
    sheets,
    "sheets.values.append",
    "Append values after the table found in a range.",
    z.strictObject({
      spreadsheetId,
      ...writeData,
      ...writeOptions,
      insertDataOption: z.enum(["OVERWRITE", "INSERT_ROWS"]).optional(),
    }),
    z
      .object({ spreadsheetId: z.string(), tableRange: z.string().optional(), updates: updated })
      .catchall(z.json()),
    { ...example, values: [["New row", 120]] },
    ({ spreadsheetId: id, range, majorDimension, values, ...options }) => ({
      method: "POST",
      path: readPath(id, range) + ":append" + queryString(options),
      body: { majorDimension, values },
    }),
  ),
  googleOperation(
    sheets,
    "sheets.values.batch-update",
    "Write an ordered batch of up to 100 ranges.",
    z.strictObject({
      spreadsheetId,
      ...writeOptions,
      data: z.array(z.strictObject(writeData)).min(1).max(100),
    }),
    z.object({ spreadsheetId: z.string(), responses: z.array(updated) }).catchall(z.json()),
    {
      spreadsheetId: example.spreadsheetId,
      data: [{ range: example.range, values: [["Revenue", 120]] }],
    },
    ({ spreadsheetId: id, ...body }) => ({
      method: "POST",
      path: `/${id}/values:batchUpdate`,
      body,
    }),
  ),
  googleOperation(
    sheets,
    "sheets.values.clear",
    "Clear values in one range, retaining formats and validation.",
    z.strictObject({ spreadsheetId, range }),
    z.object({ spreadsheetId: z.string(), clearedRange: z.string() }),
    example,
    ({ spreadsheetId: id, range }) => ({
      method: "POST",
      path: readPath(id, range) + ":clear",
      body: {},
    }),
  ),
];
