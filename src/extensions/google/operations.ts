import { API_MAJOR, type ProviderPackage } from "../provider.ts";
import { bigqueryOperations } from "./bigquery.ts";
import { sheetOperations } from "./sheets.ts";

export const googleProvider: ProviderPackage = {
  id: "google",
  apiMajor: API_MAJOR,
  version: "1.0.0",
  operations: [...sheetOperations, ...bigqueryOperations],
};
