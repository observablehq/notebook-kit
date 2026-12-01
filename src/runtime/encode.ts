/**
 * A JSON-safe encoding of an arbitrary JavaScript value, as returned by
 * notebooks eval. Arrays and JSON primitives (other than numbers that JSON
 * can’t represent) encode as themselves; everything else is a tagged object.
 */
export type Encoded =
  | null
  | boolean
  | number
  | string
  | Encoded[]
  | {$: "undefined"}
  | {$: "number"; value: "NaN" | "Infinity" | "-Infinity" | "-0"}
  | {$: "bigint"; value: string}
  | {$: "symbol"; description?: string}
  | {$: "function"; name: string}
  | {$: "date"; value: string | null}
  | {$: "regexp"; source: string; flags: string}
  | {$: "error"; name: string; message: string; stack?: string}
  | {$: "map"; entries: [Encoded, Encoded][]}
  | {$: "set"; values: Encoded[]}
  | {$: "typedarray"; type: string; values: (number | string)[]}
  | {$: "arraybuffer"; byteLength: number}
  | {$: "node"; html: string; length: number}
  | {$: "object"; class?: string; entries: Record<string, Encoded>}
  | {$: "circular"}
  | {$: "truncated"};

/** The maximum length of the HTML retained for DOM nodes. */
const MAX_HTML_LENGTH = 4096;

/** The maximum number of values encoded, guarding against enormous graphs. */
const MAX_VALUES = 2_000_000;

export function encode(value: unknown): Encoded {
  const ancestors = new Set<unknown>();
  let count = 0;

  function visit(value: unknown): Encoded {
    if (++count > MAX_VALUES) return {$: "truncated"};
    switch (typeof value) {
      case "undefined":
        return {$: "undefined"};
      case "boolean":
      case "string":
        return value;
      case "number":
        if (Object.is(value, -0)) return {$: "number", value: "-0"};
        if (!Number.isFinite(value)) return {$: "number", value: String(value) as "NaN"};
        return value;
      case "bigint":
        return {$: "bigint", value: String(value)};
      case "symbol":
        return {$: "symbol", description: value.description};
      case "function":
        return {$: "function", name: value.name};
    }
    if (value === null) return null;
    if (ancestors.has(value)) return {$: "circular"};
    if (value instanceof Date) return {$: "date", value: isNaN(+value) ? null : value.toISOString()}; // prettier-ignore
    if (value instanceof RegExp) return {$: "regexp", source: value.source, flags: value.flags};
    if (value instanceof Error) return {$: "error", name: value.name, message: value.message, stack: value.stack}; // prettier-ignore
    if (value instanceof ArrayBuffer) return {$: "arraybuffer", byteLength: value.byteLength};
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
      const values = Array.from(value as unknown as ArrayLike<number | bigint>, (d) => typeof d === "bigint" ? String(d) : d); // prettier-ignore
      return {$: "typedarray", type: value.constructor.name, values};
    }
    if (typeof Node !== "undefined" && value instanceof Node) {
      const html = isElement(value) ? value.outerHTML : (value.textContent ?? "");
      return {$: "node", html: html.slice(0, MAX_HTML_LENGTH), length: html.length};
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return Array.from(value, visit);
      if (value instanceof Map) return {$: "map", entries: Array.from(value, ([k, v]) => [visit(k), visit(v)])}; // prettier-ignore
      if (value instanceof Set) return {$: "set", values: Array.from(value, visit)};
      const entries: Record<string, Encoded> = {};
      for (const key of Object.keys(value as object)) entries[key] = visit((value as Record<string, unknown>)[key]); // prettier-ignore
      const name = getConstructorName(value as object);
      return name ? {$: "object", class: name, entries} : {$: "object", entries};
    } finally {
      ancestors.delete(value);
    }
  }

  return visit(value);
}

/** Reverses encode, as far as possible; functions and nodes become stand-ins. */
export function decode(encoded: Encoded): unknown {
  if (encoded === null || typeof encoded !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map(decode);
  switch (encoded.$) {
    case "undefined":
      return undefined;
    case "number":
      return Number(encoded.value);
    case "bigint":
      return BigInt(encoded.value);
    case "symbol":
      return Symbol(encoded.description);
    case "function":
      return {[encoded.name]: function () {}}[encoded.name];
    case "date":
      return new Date(encoded.value ?? NaN);
    case "regexp":
      return new RegExp(encoded.source, encoded.flags);
    case "error": {
      const error = new Error(encoded.message);
      error.name = encoded.name;
      error.stack = encoded.stack;
      return error;
    }
    case "map":
      return new Map(encoded.entries.map(([k, v]) => [decode(k), decode(v)]));
    case "set":
      return new Set(encoded.values.map(decode));
    case "typedarray": {
      const Type = (globalThis as Record<string, unknown>)[encoded.type] as new (values: unknown[]) => unknown; // prettier-ignore
      return new Type(encoded.type.startsWith("Big") ? encoded.values.map(BigInt) : encoded.values);
    }
    case "arraybuffer":
      return new ArrayBuffer(encoded.byteLength);
    case "node":
      return new EncodedNode(encoded.html, encoded.length);
    case "object": {
      const object = encoded.class ? new (named(encoded.class))() : {};
      for (const key in encoded.entries) (object as Record<string, unknown>)[key] = decode(encoded.entries[key]); // prettier-ignore
      return object;
    }
    case "circular":
      return Symbol.for("circular");
    case "truncated":
      return Symbol.for("truncated");
  }
}

/** A DOM node from the page, such as a chart, represented by its HTML. */
export class EncodedNode {
  constructor(
    readonly html: string,
    readonly length: number
  ) {}
  toString(): string {
    return this.length > this.html.length ? `${this.html}… (${this.length} characters)` : this.html; // prettier-ignore
  }
  toJSON(): string {
    return this.toString();
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }
}

function named(name: string): new () => object {
  return {[name]: class {}}[name];
}

function getConstructorName(value: object): string | undefined {
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return;
  return prototype.constructor?.name || undefined;
}

function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}
