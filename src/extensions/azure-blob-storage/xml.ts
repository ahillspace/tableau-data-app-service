import { SaxesParser } from "saxes";
import { reportFailure } from "../object-report.ts";

type Node = { name: string; text: string; attributes: Record<string, string>; children: Node[] };
const provider = "azure-blob-storage";
function one(node: Node, name: string, required = false) {
  const matches = node.children.filter((c) => c.name === name);
  if (matches.length > 1 || (required && matches.length !== 1))
    throw reportFailure(provider, "invalid-response");
  return matches[0];
}
function text(node: Node, name: string, required = false) {
  return one(node, name, required)?.text;
}
/** Parse only a bounded XML tree; saxes performs no external fetching and DTDs are rejected outright. */
export function parseBlobList(
  bytes: Buffer,
  scope: { account: string; container: string; prefix: string },
) {
  try {
    const input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/<!DOCTYPE/i.test(input)) throw Error();
    const parser = new SaxesParser({ xmlns: false });
    const stack: Node[] = [];
    let root: Node | undefined,
      nodes = 0;
    parser.on("doctype", () => {
      throw Error();
    });
    parser.on("error", () => {
      throw Error();
    });
    parser.on("opentag", (tag) => {
      if (++nodes > 100000 || stack.length >= 16) throw Error();
      const node: Node = {
        name: tag.name,
        text: "",
        attributes: tag.attributes as Record<string, string>,
        children: [],
      };
      const parent = stack.at(-1);
      if (parent) parent.children.push(node);
      else if (root) throw Error();
      else root = node;
      stack.push(node);
    });
    parser.on("text", (value) => {
      const node = stack.at(-1);
      if (node) node.text += value;
    });
    parser.on("cdata", () => {
      throw Error();
    });
    parser.on("closetag", () => {
      stack.pop();
    });
    parser.write(input).close();
    // ServiceEndpoint is informational (the official XML example uses HTTP); transport remains fixed HTTPS.
    if (
      !root ||
      root.name !== "EnumerationResults" ||
      ![
        `https://${scope.account}.blob.core.windows.net/`,
        `http://${scope.account}.blob.core.windows.net/`,
      ].includes(root.attributes.ServiceEndpoint ?? "") ||
      root.attributes.ContainerName !== scope.container ||
      text(root, "Prefix", true) !== scope.prefix
    )
      throw Error();
    const blobs = one(root, "Blobs", true)!;
    if (blobs.children.some((c) => c.name !== "Blob")) throw Error();
    const result = blobs.children.map((blob) => {
      const nameNode = one(blob, "Name", true)!;
      const encoded = nameNode.attributes.Encoded;
      if (encoded !== undefined && encoded !== "true" && encoded !== "false") throw Error();
      const name = encoded === "true" ? decodeURIComponent(nameNode.text) : nameNode.text;
      const properties = one(blob, "Properties", true)!;
      const listEtag = text(properties, "Etag", true)!;
      const versionId = text(blob, "VersionId"),
        isCurrentVersion = text(blob, "IsCurrentVersion");
      if (
        isCurrentVersion !== undefined &&
        isCurrentVersion !== "true" &&
        isCurrentVersion !== "false"
      )
        throw Error();
      return {
        name,
        size: text(properties, "Content-Length", true)!,
        etag: listEtag.startsWith('"') ? listEtag : `"${listEtag}"`,
        ...(text(properties, "Content-Type") !== undefined
          ? { contentType: text(properties, "Content-Type") }
          : {}),
        ...(text(properties, "Content-Encoding")
          ? { contentEncoding: text(properties, "Content-Encoding") }
          : {}),
        ...(text(properties, "Content-MD5") ? { contentMd5: text(properties, "Content-MD5") } : {}),
        ...(text(properties, "Last-Modified")
          ? { lastModified: text(properties, "Last-Modified") }
          : {}),
        ...(text(properties, "BlobType") ? { blobType: text(properties, "BlobType") } : {}),
        ...(versionId ? { versionId } : {}),
        ...(isCurrentVersion !== undefined
          ? { isCurrentVersion: isCurrentVersion === "true" }
          : {}),
      };
    });
    const marker = text(root, "NextMarker", true)!;
    if (marker.length > 16384) throw Error();
    return { blobs: result, nextMarker: marker || null };
  } catch {
    throw reportFailure(provider, "invalid-response");
  }
}
