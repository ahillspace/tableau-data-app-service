import type { FieldError } from "./errors.ts";

/** A decimal integer's mathematical value, independent of decimal/exponent spelling. */
function integerText(source: string): string | undefined {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!parts) return undefined;
  const fraction = parts[3] ?? "";
  let digits = `${parts[2]}${fraction}`.replace(/^0+/, "");
  if (!digits) return "0";
  const shift = Number(parts[4] ?? "0") - fraction.length;
  if (!Number.isSafeInteger(shift)) return undefined;
  if (shift < 0) {
    const end = digits.length + shift;
    if (end <= 0 || /[1-9]/.test(digits.slice(end))) return undefined;
    digits = digits.slice(0, end);
  } else {
    // A finite JSON number has at most 309 integer digits. Never expand an arbitrary exponent.
    if (digits.length + shift > 309) return undefined;
    digits += "0".repeat(shift);
  }
  return `${parts[1]}${digits}`;
}

/** Check integer spellings in accepted JSON, optionally limited to one envelope field. */
export function inexactJsonIntegers(json: string, field?: string): FieldError[] {
  const inexact = new WeakMap<object, Set<string>>();
  let root: object | undefined;
  const body: unknown = JSON.parse(
    json.charCodeAt(0) === 0xfeff ? json.slice(1) : json,
    function (this: object, key: string, value: unknown, context?: { source?: string }) {
      if (key === "") root = this;
      if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        Number.isInteger(value) &&
        !Number.isSafeInteger(value) &&
        context?.source !== undefined
      ) {
        const original = integerText(context.source);
        if (original !== undefined && original !== integerText(JSON.stringify(value))) {
          let keys = inexact.get(this);
          if (!keys) {
            keys = new Set();
            inexact.set(this, keys);
          }
          keys.add(key);
        }
      }
      return value;
    },
  );
  const errors: FieldError[] = [];
  const visit = (holder: object, key: string, path: string): void => {
    if (errors.length >= 30) return;
    if (inexact.get(holder)?.has(key)) {
      errors.push({ path, rule: "integer:lossless" });
      return;
    }
    const value = (holder as Record<string, unknown>)[key];
    if (value === null || typeof value !== "object") return;
    for (const childKey of Object.keys(value)) {
      if (errors.length >= 30) break;
      visit(value, childKey, path ? `${path}.${childKey}` : childKey);
    }
  };
  if (field === undefined) {
    if (root !== undefined) visit(root, "", "");
  } else if (body !== null && typeof body === "object" && Object.hasOwn(body, field))
    visit(body, field, field);
  return errors;
}
