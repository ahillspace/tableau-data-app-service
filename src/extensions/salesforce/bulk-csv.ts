import { ServiceError } from "../../platform/errors.ts";
import type { ProviderResponse } from "../provider.ts";

const invalid = () =>
  new ServiceError(
    502,
    "salesforce-bulk-invalid-csv",
    "Salesforce returned invalid or unsupported CSV",
    { upstream: "may-have-been-sent" },
  );
/** Parse the COMMA CSV dialect emitted by named query jobs; keep every cell as text. */
export async function readBulkCsv(response: ProviderResponse, maxRecords: number) {
  const encoding = response.headers.find(([k]) => k.toLowerCase() === "content-encoding")?.[1];
  if (encoding && encoding.toLowerCase() !== "identity") {
    response.body.destroy();
    throw invalid();
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += b.length;
    if (bytes > 8 * 1024 * 1024) {
      response.body.destroy();
      throw new ServiceError(
        502,
        "salesforce-bulk-response-too-large",
        "Salesforce CSV exceeds the named page limit; reduce maxRecords",
        { upstream: "may-have-been-sent" },
      );
    }
    chunks.push(b);
  }
  let csv: string;
  try {
    csv = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw invalid();
  }
  if (csv.charCodeAt(0) === 0xfeff) csv = csv.slice(1);
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let closed = false;
  let active = false;
  function field() {
    row.push(cell);
    if (row.length > 500) throw invalid();
    cell = "";
    closed = false;
    active = true;
  }
  function line() {
    field();
    records.push(row);
    if (records.length > maxRecords + 1) throw invalid();
    row = [];
    active = false;
  }
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]!;
    if (quoted) {
      if (c === '"') {
        if (csv[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else cell += c;
      continue;
    }
    if (c === '"') {
      if (cell.length || closed) throw invalid();
      quoted = true;
      active = true;
    } else if (c === ",") {
      field();
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && csv[i + 1] === "\n") i++;
      line();
    } else {
      if (closed) throw invalid();
      cell += c;
      active = true;
    }
  }
  if (quoted) throw invalid();
  if (active || row.length || cell.length || closed) line();
  const columns = records.shift();
  if (
    !columns ||
    columns.length === 0 ||
    columns.some((c) => c === "") ||
    new Set(columns).size !== columns.length
  )
    throw invalid();
  if (records.some((r) => r.length !== columns.length)) throw invalid();
  return { columns, rows: records };
}
