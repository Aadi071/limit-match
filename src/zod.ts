import { bare, isNode, walk, type Node } from "./code/read.js";
import type { Value } from "./code/values.js";

/** "none" means that every length is accepted. "unclear" is a limit that cannot be read from the code. */
export type Max = number | "none" | "unclear";

export interface Place {
  /** Path from the repo root, with forward slashes. */
  file: string;
  line: number;
}

export interface TextSchema {
  type: "text";
  max: Max;
  /** Why the limit is unclear. */
  why?: string;
  /** The field it belongs to, such as `name` in `z.object({ name: ... })`. */
  field?: string;
  place?: Place;
}

/** One field stays the same field after `.trim()`, `.pick()` and the like. */
export const keyOf = ({ field, place }: TextSchema): string => `${place?.file}:${place?.line}:${field}`;

/** The parts of a Zod schema that matter for the length of texts. */
export type Schema =
  | TextSchema
  | { type: "object"; fields: Map<string, Schema> }
  | { type: "list"; item: Schema }
  | { type: "union"; options: Schema[] }
  /** Never a text, or one of a fixed set of texts. */
  | { type: "other" }
  | { type: "unclear" };

/** What the code around a schema can tell. */
export interface Tools {
  values(node: Node | undefined): Value[];
  /** Only when the code always has the same number there. */
  number(node: Node | undefined): number | undefined;
  /** What a function gives back when it gets this. */
  follow(node: Node | undefined, given: Value[]): Value[];
  place(node: Node): Place;
}

const OTHER: Schema = { type: "other" };
const UNCLEAR: Schema = { type: "unclear" };

/** Texts of a known form. Those without a number can have any length. */
const FORMATS: Record<string, number | "none"> = {
  uuid: 36, uuidv4: 36, uuidv6: 36, uuidv7: 36, guid: 36, ulid: 26, nanoid: 21, xid: 20, ksuid: 27,
  ipv4: 15, ipv6: 45, ip: 45, cidrv4: 18, cidrv6: 49, date: 10, e164: 16, mac: 17,
  // Zod accepts any number of digits after the second.
  datetime: "none", time: "none", duration: "none",
  email: "none", url: "none", httpUrl: "none", cuid: "none", cuid2: "none", emoji: "none", base64: "none", base64url: "none", jwt: "none", hostname: "none", hex: "none",
};
const SAME = /^(min|nonempty|trim|toLowerCase|toUpperCase|normalize|slugify|startsWith|endsWith|includes|lowercase|uppercase|optional|nullable|nullish|exactOptional|nonoptional|default|prefault|catch|describe|brand|readonly|meta|register|openapi|unwrap|removeDefault|innerType|clone|strict|strip|passthrough|loose|catchall|partial|deepPartial|required|gte|minLength)$/;

const smaller = (a: Max, b: Max): Max => (a === "unclear" || b === "unclear" ? "unclear" : a === "none" ? b : b === "none" ? a : Math.min(a, b));

/** Change all texts of a schema, but not those in the fields of an object. */
function texts(schema: Schema, change: (text: TextSchema) => Schema): Schema {
  if (schema.type === "text") return change(schema);
  return schema.type === "union" ? { type: "union", options: schema.options.map((one) => texts(one, change)) } : schema;
}
const limit = (schema: Schema, max: Max, why?: string): Schema => texts(schema, (text) => ({ ...text, max: smaller(text.max, max), ...(max === "unclear" && why && { why }) }));

const CHOSEN = "the code chooses between several limits";

/** One of several schemas, chosen by code that is not run: `isMySql ? short : long`. Only equal limits are certain. */
export function oneOf(schemas: Schema[], depth = 0): Schema {
  const [first = UNCLEAR, ...others] = schemas;
  if (!others.length) return first;
  if (depth > 5 || others.some(({ type }) => type !== first.type)) return texts(first, (text) => ({ ...text, max: "unclear", why: CHOSEN }));
  if (first.type === "text") return (others as TextSchema[]).every(({ max }) => max === first.max) ? first : { ...first, max: "unclear", why: CHOSEN };
  if (first.type === "list") return { type: "list", item: oneOf([first.item, ...(others as (typeof first)[]).map(({ item }) => item)], depth + 1) };
  if (first.type !== "object") return first;
  const fields = new Map<string, Schema>();
  for (const { fields: own } of [first, ...(others as (typeof first)[])]) {
    for (const name of own.keys()) if (!fields.has(name)) fields.set(name, oneOf([first, ...(others as (typeof first)[])].flatMap((one) => one.fields.get(name) ?? []), depth + 1));
  }
  return { type: "object", fields };
}

/** Say to which field a schema belongs. Fields of an object inside keep their own place. */
function placed(schema: Schema, field: string, place: Place): Schema {
  if (schema.type === "list") return { type: "list", item: placed(schema.item, field, place) };
  return texts(schema, (text) => ({ ...text, field, place }));
}

/** Numbers that cannot be read are never guessed. */
const wanted = (node: Node | undefined, tools: Tools): [Max, string?] => {
  const number = tools.number(node);
  return number === undefined ? ["unclear", "the number is not in the code"] : [number];
};

/** `z.string()`, `z.object({ ... })` and the other functions of Zod. */
export function construct(name: string, list: Node[], tools: Tools): Schema {
  const schemas = (node: Node | undefined): Schema[] => tools.values(node).flatMap((one) => (one.is === "schema" ? [one.schema] : one.is === "list" ? one.items.flat().map((item) => (item.is === "schema" ? item.schema : UNCLEAR)) : [UNCLEAR]));
  const one = (node: Node | undefined): Schema => join(schemas(node));
  const [first, second] = list;
  const last = name.split(".").at(-1)!;
  if (/^(coerce\.)?string$/.test(name)) return { type: "text", max: "none" };
  if (last in FORMATS) return { type: "text", max: FORMATS[last]! };
  switch (name) {
    case "object":
    case "strictObject":
    case "looseObject":
    case "interface":
      return first ? { type: "object", fields: fields(first, tools) } : { type: "object", fields: new Map() };
    case "array":
    case "set":
    case "tuple":
      return first ? { type: "list", item: one(first) } : UNCLEAR;
    case "union":
    case "xor":
      return join(schemas(first));
    case "discriminatedUnion":
      return join(schemas(second));
    case "intersection":
      return both(one(first), one(second));
    case "optional":
    case "nullable":
    case "nullish":
    case "readonly":
    case "_default":
    case "prefault":
    case "partial":
    case "required":
    case "promise":
      return one(first);
    case "preprocess":
      return one(second);
    case "pipe":
      return apply(one(first), "pipe", [second!], tools);
    case "lazy":
      return join(tools.follow(first, []).map((value) => (value.is === "schema" ? value.schema : UNCLEAR)));
    case "extend":
    case "merge":
    case "pick":
    case "omit":
      return second ? apply(one(first), name, [second], tools) : UNCLEAR;
    // The checks of Zod Mini: `z.string().check(z.maxLength(80))`
    case "maxLength":
    case "length": {
      const [max, why] = wanted(first, tools);
      return { type: "text", max, ...(why && { why }) };
    }
    case "minLength":
    case "trim":
    case "toLowerCase":
    case "toUpperCase":
    case "startsWith":
    case "endsWith":
    case "includes":
      return { type: "text", max: "none" };
    case "regex":
      return apply({ type: "text", max: "none" }, "regex", list, tools);
    case "any":
    case "unknown":
    case "custom":
    case "instanceof":
    case "templateLiteral":
    case "json":
      return UNCLEAR;
    default:
      return /^(coerce\.)?(number|int|int32|uint32|int64|uint64|float32|float64|boolean|bigint|date)$|^(enum|nativeEnum|literal|null|undefined|void|never|nan|record|partialRecord|map|file|symbol|function|stringbool)$/.test(name) ? OTHER : UNCLEAR;
  }
}

/** The fields in `{ name: z.string(), ...other.shape }`. */
function fields(node: Node, tools: Tools): Map<string, Schema> {
  const found = new Map<string, Schema>();
  const code = bare(node);
  if (code.type !== "ObjectExpression") {
    for (const value of tools.values(node)) if (value.is === "object") for (const [name, list] of value.fields) found.set(name, join(list.map((one) => (one.is === "schema" ? one.schema : UNCLEAR))));
    return found;
  }
  for (const part of code.properties as Node[]) {
    if (part.type === "SpreadElement") for (const [name, schema] of fields(part.argument as Node, tools)) found.set(name, schema);
    const key = part.key as Node | undefined;
    const name = part.computed || !key ? undefined : ((key.name ?? key.value) as string | undefined);
    if (name === undefined || part.type !== "ObjectProperty") continue;
    const schema = join(tools.values(part.value as Node).map((one) => (one.is === "schema" ? one.schema : UNCLEAR)));
    found.set(String(name), placed(schema, String(name), tools.place(part)));
  }
  return found;
}

const join = (schemas: Schema[]): Schema => (schemas.length === 1 ? schemas[0]! : schemas.length ? { type: "union", options: schemas } : UNCLEAR);

/** What passes two schemas at once. */
function both(a: Schema, b: Schema): Schema {
  if (a.type === "object" && b.type === "object") return { type: "object", fields: new Map([...a.fields, ...b.fields]) };
  if (a.type === "text" && b.type === "text") return { ...a, max: smaller(a.max, b.max) };
  return a.type === "other" || b.type === "other" ? OTHER : UNCLEAR;
}

/** One method of a schema, such as `.max(80)` or `.extend({ ... })`. */
export function apply(schema: Schema, method: string, list: Node[], tools: Tools): Schema {
  const [first] = list;
  const given = (): Schema => join(tools.values(first).map((one) => (one.is === "schema" ? one.schema : UNCLEAR)));
  if (SAME.test(method)) return schema;
  switch (method) {
    case "max":
    case "length":
    case "lte":
    case "maxLength":
      // For a list, this is the number of items.
      return schema.type === "list" ? schema : limit(schema, ...wanted(first, tools));
    case "array":
      return { type: "list", item: schema };
    case "or":
      return join([schema, given()]);
    case "and":
      return both(schema, given());
    case "pipe": {
      const next = given();
      return schema.type === "text" && next.type === "text" ? limit(schema, next.max, next.why) : next;
    }
    case "regex":
      return isOpen(first) ? schema : limit(schema, "unclear", "a regex may limit it");
    case "check": {
      const checks = list.flatMap((one) => tools.values(one));
      return checks.reduce((all, one) => (one.is === "schema" && one.schema.type === "text" ? limit(all, one.schema.max, one.schema.why) : limit(all, "unclear", "it has its own check")), schema);
    }
    case "refine":
    case "superRefine":
    case "refinement":
      return refined(schema, first, tools);
    case "transform":
    case "overwrite":
      return changed(schema, first, tools);
    case "extend":
    case "safeExtend":
    case "augment":
    case "setKey":
      return schema.type === "object" && first ? { type: "object", fields: new Map([...schema.fields, ...fields(first, tools)]) } : UNCLEAR;
    case "merge": {
      const other = given();
      return schema.type === "object" && other.type === "object" ? { type: "object", fields: new Map([...schema.fields, ...other.fields]) } : UNCLEAR;
    }
    case "pick":
    case "omit": {
      const names = new Set(tools.values(first).flatMap((one) => (one.is === "object" ? [...one.fields.keys()] : [])));
      return schema.type === "object" && names.size ? { type: "object", fields: new Map([...schema.fields].filter(([name]) => names.has(name) === (method === "pick"))) } : UNCLEAR;
    }
    default:
      if (method in FORMATS && schema.type === "text") return limit(schema, FORMATS[method]!);
      return schema.type === "other" ? OTHER : UNCLEAR;
  }
}

/** A check in code can limit the length, and only running it would tell. */
function refined(schema: Schema, check: Node | undefined, tools: Tools): Schema {
  if (schema.type !== "object") return limit(schema, "unclear", "it has its own check");
  if (!check) return schema;
  const body = bare(check);
  const functions = /Function/.test(body.type) ? [body] : tools.values(check).flatMap((one) => (one.is === "function" ? [one.node] : []));
  const nodes = functions.flatMap((one) => [...walk(one)]);
  // `(form) => form.name.length <= 80`
  if (functions.length && !nodes.some((node) => node.type === "Identifier" && node.name === "length")) return schema;
  const names = new Set(nodes.map((node) => node.name ?? node.value));
  return { type: "object", fields: new Map([...schema.fields].map(([name, one]) => [name, !functions.length || names.has(name) ? limit(one, "unclear", "it has its own check") : one])) };
}

/** `.transform((text) => text.trim())` leaves the text as it was. Most others give something else. */
function changed(schema: Schema, change: Node | undefined, tools: Tools): Schema {
  if (schema.type === "other") return OTHER;
  const results = tools.follow(change, [{ is: "data", schema }]).map((one): Schema => (one.is === "data" ? one.schema : one.is === "object" ? asSchema(one) : UNCLEAR));
  return join([...new Set(results)]);
}

/** The object that a `transform` gives, as a schema with the same fields. */
function asSchema(value: Extract<Value, { is: "object" }>): Schema {
  const found = new Map<string, Schema>();
  for (const one of value.spread) if (one.is === "data" && one.schema.type === "object") for (const [name, schema] of one.schema.fields) if (!value.without?.includes(name)) found.set(name, schema);
  for (const [name, list] of value.fields) found.set(name, list.length ? join(list.map((one) => (one.is === "data" ? one.schema : UNCLEAR))) : OTHER);
  return { type: "object", fields: found };
}

/** Whether a regex surely accepts texts of any length. `/^#[0-9a-f]{6}$/` does not. */
function isOpen(node: Node | undefined): boolean {
  if (!isNode(node) || node.type !== "RegExpLiteral") return false;
  const pattern = (node.pattern as string).replace(/\\./g, "_").replace(/\[[^\]]*\]/g, "_");
  // Text before or after the match is free.
  if (!pattern.startsWith("^") || !pattern.endsWith("$")) return !/[\^$]/.test(pattern) || !pattern.includes("|");
  return /[*+]|\{\d+,\}/.test(pattern) && !/\(\?[=!<]/.test(pattern);
}
