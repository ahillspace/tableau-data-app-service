/** Versioned, opt-in browser controls; native provider bodies remain streamed. */
export const NATIVE_CARRIER = "Tableau-Service-Native-Response";
export const NATIVE_METHOD = "Tableau-Service-Native-Method";
export const NATIVE_METADATA = "Tableau-Service-Native-Metadata";
export const NATIVE_ORIGIN = "Tableau-Service-Native-Origin";
const MAX_METADATA = 65536;
export type NativeResponseMetadata = { version: 1; status: number; headers: [string, string][] };

export function encodeNativeMetadata(value: NativeResponseMetadata): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  const encoded = btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (encoded.length > MAX_METADATA)
    throw new Error("Native response metadata exceeds its carrier limit");
  return encoded;
}

export function decodeNativeMetadata(
  encoded: string,
  tunneledHead: boolean,
): NativeResponseMetadata {
  if (encoded.length > MAX_METADATA || !/^[A-Za-z0-9_-]+$/.test(encoded))
    throw new Error("Invalid native response metadata");
  const raw = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  const value = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(raw, (char) => char.charCodeAt(0)),
    ),
  );
  if (
    value?.version !== 1 ||
    Object.keys(value).length !== 3 ||
    !Number.isInteger(value.status) ||
    value.status < (tunneledHead ? 200 : 300) ||
    value.status > (tunneledHead ? 599 : 399) ||
    !Array.isArray(value.headers) ||
    value.headers.some(
      (pair: unknown) =>
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        pair.some((part) => typeof part !== "string") ||
        pair[0].toLowerCase().startsWith("tableau-service-"),
    )
  )
    throw new Error("Invalid native response metadata");
  // Use the platform's header grammar before handing a body stream to the Response constructor.
  new Headers(value.headers);
  return value as NativeResponseMetadata;
}
