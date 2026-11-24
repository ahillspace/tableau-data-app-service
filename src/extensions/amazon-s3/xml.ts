import { SaxesParser } from "saxes";
import { reportFailure } from "../object-report.ts";

type Node = { name: string; text: string; children: Node[] };
/** Bounded, non-networked XML parse. Reject DTDs and ambiguous singleton elements. */
export function parseS3List(
  bytes: Buffer,
  scope: { bucket: string; prefix: string; maxKeys: number },
) {
  try {
    const input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/<!DOCTYPE/i.test(input)) throw Error();
    const parser = new SaxesParser({ xmlns: false });
    const stack: Node[] = [];
    let root: Node | undefined,
      count = 0;
    parser.on("error", () => {
      throw Error();
    });
    parser.on("doctype", () => {
      throw Error();
    });
    parser.on("cdata", () => {
      throw Error();
    });
    parser.on("opentag", (tag) => {
      if (++count > 25000 || stack.length >= 8) throw Error();
      const node = { name: tag.name, text: "", children: [] as Node[] };
      if (stack.length) stack.at(-1)!.children.push(node);
      else if (root) throw Error();
      else {
        root = node;
        if (tag.attributes.xmlns !== "http://s3.amazonaws.com/doc/2006-03-01/") throw Error();
      }
      stack.push(node);
    });
    parser.on("text", (text) => {
      if (stack.length) stack.at(-1)!.text += text;
    });
    parser.on("closetag", () => {
      stack.pop();
    });
    parser.write(input).close();
    function text(node: Node, name: string, required = true) {
      const matches = node.children.filter((c) => c.name === name);
      if (matches.length > 1 || (required && matches.length !== 1) || matches[0]?.children.length)
        throw Error();
      return matches[0]?.text;
    }
    if (
      !root ||
      root.name !== "ListBucketResult" ||
      text(root, "Name") !== scope.bucket ||
      text(root, "EncodingType") !== "url" ||
      decodeURIComponent(text(root, "Prefix")!) !== scope.prefix ||
      text(root, "MaxKeys") !== String(scope.maxKeys)
    )
      throw Error();
    const items = root.children
      .filter((c) => c.name === "Contents")
      .map((c) => ({
        key: decodeURIComponent(text(c, "Key")!),
        etag: text(c, "ETag")!,
        size: text(c, "Size")!,
        lastModified: text(c, "LastModified")!,
        ...(text(c, "StorageClass", false)
          ? { storageClass: text(c, "StorageClass", false)! }
          : {}),
        checksumAlgorithms: c.children
          .filter((n) => n.name === "ChecksumAlgorithm")
          .map((n) => {
            if (n.children.length) throw Error();
            return n.text;
          }),
        ...(text(c, "ChecksumType", false)
          ? { checksumType: text(c, "ChecksumType", false)! }
          : {}),
      }));
    if (
      text(root, "KeyCount") !== String(items.length) ||
      items.length > scope.maxKeys ||
      new Set(items.map((i) => i.key)).size !== items.length ||
      root.children.some((c) => c.name === "CommonPrefixes")
    )
      throw Error();
    const truncated = text(root, "IsTruncated");
    const token = text(root, "NextContinuationToken", false);
    if (
      !["true", "false"].includes(truncated!) ||
      (truncated === "true" && !token) ||
      (truncated === "false" && token)
    )
      throw Error();
    return { items, isTruncated: truncated === "true", nextContinuationToken: token ?? null };
  } catch {
    throw reportFailure("amazon-s3", "invalid-response");
  }
}
