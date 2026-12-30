import { apply, construct, oneOf, type Max, type Schema } from "../zod.js";
import type { Code, Export, Project } from "./project.js";
import { bare, children, isCall, isFunction, isMember, isNode, nameOf, propertyOf, type Node } from "./read.js";
import type { Binding, Step } from "./scopes.js";

/**
 * What a piece of code can be. A name can have several values, such as in `a ? b : c`,
 * so everything here works with lists. An empty list means "no text", such as `null`.
 */
export type Value =
  | { is: "unknown" }
  | { is: "text"; text: string }
  | { is: "number"; number: number }
  /** Fields that are written out, and what the rest is spread from. */
  | { is: "object"; fields: Map<string, Value[]>; spread: Value[]; without?: string[] }
  | { is: "list"; items: Value[][] }
  | { is: "schema"; schema: Schema }
  /** What a schema gives back after its check, and the result of `safeParse` around it. */
  | { is: "data"; schema: Schema }
  | { is: "outcome"; schema: Schema }
  /** `z` itself, or one of its functions. */
  | { is: "zod"; name: string }
  | { is: "module"; file: Code }
  | { is: "function"; node: Node; file: Code; env: Env }
  /** What a query gives back. It was checked before it was saved. */
  | { is: "row" }
  /** What a user typed, as `useState` keeps it. The path is the field in it, and `used` is where it was taken for something else. */
  | { is: "state"; node: Node; path: string; used?: { node: Node; file: Code } };

/** The values of parameters while a function is followed. */
type Env = ReadonlyMap<Binding, Value[]>;

/** Where an exported name comes from. */
type Origin = Export & { file: Code };

export const UNKNOWN: Value[] = [{ is: "unknown" }];
const NOTHING: Env = new Map();
const ZOD = /^(zod(\/(v3|v4|mini|v4\/mini|v4-mini|v4\/core))?|@hono\/zod-openapi|astro\/zod|astro:schema|astro:content)$/;

/** Functions can call each other without an end, and long chains cost time. */
const DEEPEST = 6;
const MOST_STEPS = 30_000;
const MOST_CALLERS = 40;

/** Texts that stay as long as they were, or get shorter only by spaces. */
const SAME = new Set(["trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase", "normalize", "toString", "valueOf"]);
const CUT = new Set(["slice", "substring", "substr"]);
/** Lists that hold the same things after it. */
const SAME_LIST = new Set(["filter", "sort", "toSorted", "reverse", "toReversed", "slice", "concat", "flat"]);

/**
 * Follows values through the code of a project. Nothing is run.
 * What cannot be worked out is "unknown", and is never guessed.
 */
export class Values {
  readonly #known = new Map<Node, Value[]>();
  /** What is being worked out, for each set of parameters. */
  readonly #busy = new WeakMap<Env, Set<Node>>();
  readonly #callers = new Map<Node, { node: Node; file: Code }[]>();
  /** Files whose functions were followed. What they check also counts. */
  readonly followed = new Set<string>();
  readonly #origins = new Map<string, Origin | undefined>();
  #depth = 0;
  #steps = 0;
  /** How often something was given up. What depends on that is not kept. */
  #given = 0;

  constructor(readonly project: Project) {}

  /** All values that a piece of code can have. */
  of(node: Node, file: Code): Value[] {
    this.#steps = 0;
    return this.#value(node, file, NOTHING);
  }

  /** The number that a piece of code always has, if there is one. */
  #number(node: Node | undefined, file: Code, env: Env): number | undefined {
    const values = node ? this.#value(node, file, env) : [];
    const [first] = values;
    return first?.is === "number" && values.every((one) => one.is === "number" && one.number === first.number) ? first.number : undefined;
  }

  number(node: Node, file: Code): number | undefined {
    return this.#number(node, file, NOTHING);
  }

  #value(node: Node, file: Code, env: Env): Value[] {
    const known = env.size ? undefined : this.#known.get(node);
    if (known) return known;
    let busy = this.#busy.get(env);
    if (!busy) this.#busy.set(env, (busy = new Set()));
    // A value that needs itself is not known.
    if (++this.#steps > MOST_STEPS || busy.has(node)) return this.#giveUp();
    const before = this.#given;
    busy.add(node);
    const value = unique(this.#work(node, file, env));
    busy.delete(node);
    if (!env.size && (this.#given === before || (this.#depth === 0 && this.#steps <= MOST_STEPS))) this.#known.set(node, value);
    return value;
  }

  #giveUp(): Value[] {
    this.#given++;
    return UNKNOWN;
  }

  #work(wrapped: Node, file: Code, env: Env): Value[] {
    const node = bare(wrapped);
    const value = (part: unknown): Value[] => (isNode(part) ? this.#value(part, file, env) : UNKNOWN);
    switch (node.type) {
      case "StringLiteral":
        return [{ is: "text", text: node.value as string }];
      case "NumericLiteral":
        return [{ is: "number", number: node.value as number }];
      case "NullLiteral":
      case "BooleanLiteral":
        return [];
      case "TemplateLiteral": {
        const [quasis, parts] = [node.quasis as { value: { cooked: string } }[], node.expressions as Node[]];
        if (!parts.length) return [{ is: "text", text: quasis[0]!.value.cooked }];
        return parts.length === 1 && quasis.every((quasi) => !quasi.value.cooked) ? value(parts[0]) : UNKNOWN;
      }
      case "UnaryExpression":
        return node.operator === "void" || node.operator === "!" ? [] : UNKNOWN;
      case "BinaryExpression": {
        const [left, right] = [this.#number(node.left as Node, file, env), this.#number(node.right as Node, file, env)];
        const result = left === undefined || right === undefined ? undefined : { "+": left + right, "-": left - right, "*": left * right, "/": left / right, "**": left ** right }[node.operator as string];
        return result === undefined ? UNKNOWN : [{ is: "number", number: result }];
      }
      case "LogicalExpression":
        return node.operator === "&&" ? used(node.right as Node, value(node.right), file) : [...value(node.left), ...value(node.right)];
      case "ConditionalExpression":
        return chosen([node.consequent, node.alternate].flatMap((part) => used(part as Node, value(part), file)));
      case "AssignmentExpression":
        return node.operator === "=" ? value(node.right) : UNKNOWN;
      case "ArrayExpression":
        return [{ is: "list", items: (node.elements as Node[]).map((one) => (one?.type === "SpreadElement" ? value(one.argument).flatMap((list) => (list.is === "list" ? list.items.flat() : UNKNOWN)) : value(one))) }];
      case "ObjectExpression": {
        const [fields, spread]: [Map<string, Value[]>, Value[]] = [new Map(), []];
        for (const one of node.properties as Node[]) {
          const name = one.computed ? undefined : nameOf(one.key);
          if (one.type === "SpreadElement") spread.push(...value(one.argument));
          else if (name !== undefined) fields.set(name, one.type === "ObjectProperty" ? used(one, value(one.value), file) : [{ is: "function", node: one, file, env }]);
        }
        return [{ is: "object", fields, spread }];
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration":
        return [{ is: "function", node, file, env }];
      case "Identifier":
        return node.name === "undefined" ? [] : this.#named(node, file, env);
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const name = propertyOf(node);
        if (name !== undefined) return this.member(value(node.object), name);
        const items = value(node.object).flatMap((one) => (one.is === "list" ? one.items.flat() : one.is === "row" ? [one] : []));
        return items.length ? items : UNKNOWN;
      }
      case "CallExpression":
      case "OptionalCallExpression":
        return this.#call(node, file, env);
      default:
        return UNKNOWN;
    }
  }

  /** The value of a field. */
  member(values: Value[], name: string): Value[] {
    return values.flatMap((one): Value[] => {
      switch (one.is) {
        case "object":
          if (one.without?.includes(name)) return [];
          return one.fields.get(name) ?? (one.spread.length ? this.member(one.spread, name) : []);
        case "data":
          return fieldsOf(one.schema, name).map((schema) => ({ is: "data", schema }));
        case "outcome":
          return name === "data" ? [{ is: "data", schema: one.schema }] : UNKNOWN;
        case "schema":
          if (name === "shape" && one.schema.type === "object") return [{ is: "object", spread: [], fields: new Map([...one.schema.fields].map(([key, schema]) => [key, [{ is: "schema", schema }]])) }];
          return name === "element" && one.schema.type === "list" ? [{ is: "schema", schema: one.schema.item }] : UNKNOWN;
        case "zod":
          return [{ is: "zod", name: one.name ? `${one.name}.${name}` : name === "z" ? "" : name }];
        case "module":
          return this.#exported(one.file, name);
        case "list":
          return /^\d+$/.test(name) ? (one.items[Number(name)] ?? UNKNOWN) : UNKNOWN;
        case "row":
          return [one];
        case "state":
          return [{ ...one, path: `${one.path}.${name}` }];
        default:
          return UNKNOWN;
      }
    });
  }

  #into(values: Value[], steps: Step[]): Value[] {
    let at = values;
    for (const step of steps) {
      if (typeof step === "string") at = this.member(at, step);
      else if (typeof step === "number") at = at.flatMap((one) => (one.is === "row" ? [one] : one.is === "list" ? (one.items[step] ?? UNKNOWN) : one.is === "data" && one.schema.type === "list" ? [{ is: "data" as const, schema: one.schema.item }] : UNKNOWN));
      else at = at.map((one) => (one.is === "unknown" || one.is === "row" ? one : { is: "object", fields: new Map(), spread: [one], without: step.without }));
    }
    return at;
  }

  #named(node: Node, file: Code, env: Env): Value[] {
    const binding = file.find(node.name as string, node);
    return binding ? this.#bound(binding, file, env) : UNKNOWN;
  }

  #bound(binding: Binding, file: Code, env: Env): Value[] {
    const given = env.get(binding);
    if (given) return given;
    if (binding.from) return this.#imported(binding.from, file);
    // `let schema = z.string(); if (max) schema = schema.max(max);`
    const values = chosen(binding.sources.flatMap(({ node, steps }) => this.#into(this.#value(node, file, env), steps)));
    if (binding.parameter) values.push(...this.#parameter(binding, file));
    if (!binding.sources.length && !binding.parameter) return UNKNOWN;
    if (!binding.fields.length) return values;
    // `data.name = x`, in any order and under any condition.
    const fields = new Map<string, Value[]>();
    const spread = [...values];
    for (const { name, node } of binding.fields) {
      const more = this.#value(node, file, env);
      if (name === undefined) spread.push(...more);
      else fields.set(name, [...(fields.get(name) ?? this.member(values, name).filter((one) => one.is !== "unknown")), ...more]);
    }
    return [{ is: "object", fields, spread }];
  }

  #imported({ path, name }: { path: string; name: string }, file: Code): Value[] {
    if (ZOD.test(path)) return [{ is: "zod", name: /^(z|default|\*)$/.test(name) ? "" : name }];
    const target = this.project.resolve(file.path, path);
    const code = target === undefined ? undefined : this.project.code(target);
    if (!code) return UNKNOWN;
    return name === "*" ? [{ is: "module", file: code }] : this.#exported(code, name);
  }

  #exported(file: Code, name: string): Value[] {
    const target = this.#origin(file, name);
    if (!target) return this.#oldExport(file, name);
    if (target.from) return this.#imported(target.from, target.file);
    return target.binding ? this.#bound(target.binding, target.file, NOTHING) : target.node ? this.#value(target.node, target.file, NOTHING) : UNKNOWN;
  }

  /** The file that has an exported name, also when others pass it on with `export * from`. */
  #origin(file: Code, name: string): Origin | undefined {
    const key = `${file.path}\0${name}`;
    if (this.#origins.has(key)) return this.#origins.get(key);
    const [seen, waiting] = [new Set([file.path]), [file]];
    let found: Origin | undefined;
    for (const code of waiting) {
      const own = code.exports.names.get(name);
      if (own) {
        found = { ...own, file: code };
        break;
      }
      if (name === "default") break;
      for (const source of code.exports.all) {
        if (ZOD.test(source) && name === "z") found = { from: { path: source, name }, file: code };
        const target = this.project.resolve(code.path, source);
        const next = target === undefined || seen.has(target) ? undefined : this.project.code(target);
        if (!next) continue;
        seen.add(next.path);
        waiting.push(next);
      }
      if (found) break;
    }
    this.#origins.set(key, found);
    return found;
  }

  /** `module.exports = { a }` and `exports.a = ...` */
  #oldExport(file: Code, name: string): Value[] {
    for (const statement of file.program.body as Node[]) {
      const node = statement.expression as Node | undefined;
      if (statement.type !== "ExpressionStatement" || node?.type !== "AssignmentExpression" || !isMember(node.left)) continue;
      const [object, property] = [node.left.object as Node, propertyOf(node.left)];
      const whole = nameOf(object) === "module" && property === "exports";
      if (whole) return name === "default" ? this.#value(node.right as Node, file, NOTHING) : this.member(this.#value(node.right as Node, file, NOTHING), name);
      if (property === name && (nameOf(object) === "exports" || (isMember(object) && nameOf(object.object) === "module"))) return this.#value(node.right as Node, file, NOTHING);
    }
    return UNKNOWN;
  }

  /** What a function gets: by its type, by the library that calls it, or from its callers. */
  #parameter({ parameter }: Binding, file: Code): Value[] {
    const { owner, index, steps, type } = parameter!;
    const usable = (values: Value[]): boolean => values.some((one) => one.is !== "unknown");
    const typed = type ? this.#into(this.#typed(type, file), steps) : [];
    if (usable(typed)) return typed;
    const checked = this.#into(this.#checkedBefore(owner, index, file), steps);
    if (usable(checked)) return checked;
    if (this.#depth >= DEEPEST) return this.#giveUp();
    this.#depth++;
    const found = this.callers(owner, file).flatMap(({ node, file: from }) => {
      this.followed.add(from.path);
      const list = node.arguments as Node[];
      return list[index] ? this.#into(this.#value(list[index], from, NOTHING), steps) : [];
    });
    this.#depth--;
    return found.length ? found : UNKNOWN;
  }

  /** `procedure.input(schema).mutation(({ input }) => ...)`, as in tRPC, oRPC and next-safe-action. */
  #checkedBefore(owner: Node, index: number, file: Code): Value[] {
    const call = file.parent(owner);
    if (index !== 0 || !isCall(call) || !isMember(call.callee)) return UNKNOWN;
    for (let at = bare(call.callee.object as Node); isCall(at) && isMember(at.callee); at = bare(at.callee.object as Node)) {
      if (!/^(input|inputSchema|schema|validator|inputValidator)$/.test(propertyOf(at.callee) ?? "")) continue;
      const data = this.#value((at.arguments as Node[])[0] ?? at, file, NOTHING).flatMap((one): Value[] => (one.is === "schema" ? [{ is: "data", schema: one.schema }] : []));
      if (data.length) return [{ is: "object", spread: [], fields: new Map(["input", "parsedInput", "data"].map((name) => [name, data])) }];
    }
    return UNKNOWN;
  }

  /** All places that call a function of the project. */
  callers(owner: Node, file: Code): { node: Node; file: Code }[] {
    const known = this.#callers.get(owner);
    if (known) return known;
    const found: { node: Node; file: Code }[] = [];
    this.#callers.set(owner, found);
    // `this.users.create(a)`: which class that is, only the types would tell.
    if (/^Class/.test(owner.type)) return found;
    const parent = file.parent(owner);
    const name = nameOf(owner.id) ?? (parent?.type === "VariableDeclarator" ? nameOf(parent.id) : /^Object(Property|Method)$/.test(parent?.type ?? "") ? nameOf(parent!.key) : undefined);
    if (name === undefined) return found;
    // Nothing else can call a function that is not exported.
    const own = /^Object/.test(parent?.type ?? "") || exportsIt(file, name) ? this.project.callers(name) : [file.path];
    for (const path of own) {
      const code = this.project.code(path);
      for (const node of code?.calls(name) ?? []) {
        if (!code) continue;
        if (this.#value(bare(node.callee as Node), code, NOTHING).some((one) => one.is === "function" && one.node === owner)) found.push({ node, file: code });
        if (found.length >= MOST_CALLERS) return found;
      }
    }
    return found;
  }

  /** The values that a type allows, as far as it comes from a schema: `z.infer<typeof schema>`. */
  #typed(type: Node, file: Code, depth = 0): Value[] {
    if (depth > 8) return UNKNOWN;
    const typed = (part: unknown, from = file): Value[] => (isNode(part) ? this.#typed(part, from, depth + 1) : UNKNOWN);
    switch (type.type) {
      case "TSTypeLiteral":
      case "TSInterfaceBody": {
        const members = (type.members ?? type.body) as Node[];
        const fields = members.flatMap((one): [string, Value[]][] => {
          const name = one.type === "TSPropertySignature" ? nameOf(one.key) : undefined;
          return name === undefined ? [] : [[name, typed((one.typeAnnotation as Node | undefined)?.typeAnnotation)]];
        });
        // Without a schema inside, the callers say more than the type.
        return fields.some(([, values]) => values.some((one) => one.is !== "unknown")) ? [{ is: "object", spread: [], fields: new Map(fields) }] : UNKNOWN;
      }
      case "TSParenthesizedType":
        return typed(type.typeAnnotation);
      case "TSUnionType":
        return (type.types as Node[]).flatMap((one) => typed(one)).filter((one) => one.is !== "unknown");
      case "TSIntersectionType":
        return [{ is: "object", fields: new Map(), spread: (type.types as Node[]).flatMap((one) => typed(one)).filter((one) => one.is !== "unknown") }];
      case "TSArrayType":
        return [{ is: "list", items: [typed(type.elementType)] }];
      case "TSTypeReference":
        break;
      default:
        return UNKNOWN;
    }
    const name = type.typeName as Node;
    const [argument] = ((type.typeParameters ?? type.typeArguments) as { params?: Node[] } | undefined)?.params ?? [];
    const last = nameOf(name.type === "TSQualifiedName" ? name.right : name) ?? "";
    if (/^(infer|output|input|TypeOf|Infer)$/.test(last) && argument?.type === "TSTypeQuery") {
      const target = argument.exprName as Node;
      const schema = target.type === "Identifier" ? this.#named(target, file, NOTHING) : UNKNOWN;
      return schema.flatMap((one): Value[] => (one.is === "schema" ? [{ is: "data", schema: one.schema }] : UNKNOWN));
    }
    if (argument && /^(Partial|Required|Readonly|Promise|NonNullable|Awaited|Omit|Pick)$/.test(last)) return typed(argument);
    if (argument && /^(Array|ReadonlyArray)$/.test(last)) return [{ is: "list", items: [typed(argument)] }];
    const binding = name.type === "Identifier" ? file.find(last, type, "types") : undefined;
    if (!binding) return UNKNOWN;
    if (binding.type) return typed(binding.type);
    const found = binding.from && this.#exportedType(file, binding.from);
    return found ? typed(found.type, found.file) : UNKNOWN;
  }

  #exportedType(from: Code, { path, name }: { path: string; name: string }, depth = 0): { type: Node; file: Code } | undefined {
    const target = this.project.resolve(from.path, path);
    const start = target === undefined || depth > 8 ? undefined : this.project.code(target);
    const origin = start && this.#origin(start, name);
    if (!origin) return undefined;
    if (origin.from) return this.#exportedType(origin.file, origin.from, depth + 1);
    const own = origin.file.top.types.get(origin.binding?.name ?? name);
    if (own?.type) return { type: own.type, file: origin.file };
    return own?.from && this.#exportedType(origin.file, own.from, depth + 1);
  }

  #call(node: Node, file: Code, env: Env): Value[] {
    const callee = bare(node.callee as Node);
    const list = node.arguments as Node[];
    const value = (part: Node | undefined): Value[] => (part ? this.#value(part, file, env) : []);
    const method = isMember(callee) ? propertyOf(callee) : undefined;
    const owner = isMember(callee) ? nameOf(callee.object) : undefined;

    if ((method ?? nameOf(callee)) === "useState") return [{ is: "list", items: [[{ is: "state", node, path: "" }], UNKNOWN] }];
    if ((owner === "JSON" && method === "stringify") || nameOf(callee) === "String" || (owner === "Object" && method === "freeze")) return value(list[0]);
    if (owner === "Object" && method === "assign") return [{ is: "object", fields: new Map(), spread: list.flatMap(value) }];
    if (owner === "Promise" && method === "all") return value(list[0]);
    if (nameOf(callee) === "require" && list[0]?.type === "StringLiteral") {
      const target = list[0].value as string;
      return ZOD.test(target) ? [{ is: "zod", name: "" }] : this.#imported({ path: target, name: "*" }, file);
    }
    // Hono: `app.post("/", zValidator("json", schema), (c) => c.req.valid("json"))`
    if (method === "valid" && list[0]) return this.#validated(node, list[0], file);

    const tools = {
      values: value,
      number: (part: Node | undefined) => this.#number(part, file, env),
      follow: (part: Node | undefined, given: Value[]) => value(part).flatMap((one) => (one.is === "function" ? this.#follow(one, [given]) : UNKNOWN)),
      place: (at: Node) => ({ file: file.path, line: at.loc.start.line }),
    };
    if (isMember(callee) && method !== undefined) {
      if (isQuery(callee.object as Node, method)) return [{ is: "row" }];
      const object = value(callee.object as Node);
      const stored = (): boolean => value(list[0]).some((one) => one.is === "row");
      const special = object.flatMap((one): Value[] => {
        if (one.is === "schema") {
          const [direct, safe] = [/^(parse|parseAsync|decode|decodeAsync)$/.test(method), /^(safeParse|safeParseAsync|spa|safeDecode)$/.test(method)];
          if ((direct || safe) && stored()) return [{ is: "row" }];
          if (direct || safe) return [{ is: safe ? "outcome" : "data", schema: one.schema }];
          return [{ is: "schema", schema: apply(one.schema, method, list, tools) }];
        }
        if (one.is === "data" && one.schema.type === "text") {
          if (SAME.has(method)) return [one];
          if (!CUT.has(method)) return UNKNOWN;
          const [from, to] = [tools.number(list[0]), tools.number(list[1])];
          const max: Max = from === 0 && to !== undefined && to >= 0 ? (typeof one.schema.max === "number" ? Math.min(one.schema.max, to) : one.schema.max === "none" ? to : "unclear") : "unclear";
          return [{ is: "data", schema: { ...one.schema, max } }];
        }
        if (one.is === "state") return SAME.has(method) ? [one] : UNKNOWN;
        if (one.is === "row") return method === "map" || method === "flatMap" ? [{ is: "list", items: [tools.follow(list[0], [one])] }] : [one];
        if (one.is === "list" || (one.is === "data" && one.schema.type === "list")) {
          const items = one.is === "list" ? one.items.flat() : [{ is: "data" as const, schema: one.schema.type === "list" ? one.schema.item : one.schema }];
          if (SAME_LIST.has(method)) return [{ is: "list", items: [items] }];
          if (method === "map" || method === "flatMap") return [{ is: "list", items: [tools.follow(list[0], items)] }];
          if (/^(find|findLast|at|pop|shift)$/.test(method)) return items;
        }
        return [];
      });
      if (special.length) return special;
    }
    return value(callee).flatMap((one): Value[] => {
      if (one.is === "zod") {
        const schema = construct(one.name, list, tools);
        return [{ is: "schema", schema: schema.type === "text" ? { ...schema, place: tools.place(node) } : schema }];
      }
      return one.is === "function" ? this.#follow(one, list.map((part) => (part.type === "SpreadElement" ? UNKNOWN : value(part)))) : UNKNOWN;
    });
  }

  #validated(node: Node, kind: Node, file: Code): Value[] {
    for (let at = file.parent(node); at; at = file.parent(at)) {
      if (!isFunction(at)) continue;
      const call = file.parent(at);
      if (!isCall(call)) continue;
      for (const one of call.arguments as Node[]) {
        const [first, schema] = isCall(one) ? (one.arguments as Node[]) : [];
        if (!schema || nameOf(first) !== nameOf(kind)) continue;
        return this.#value(schema, file, NOTHING).flatMap((found): Value[] => (found.is === "schema" ? [{ is: "data", schema: found.schema }] : UNKNOWN));
      }
    }
    return UNKNOWN;
  }

  /** What a function of the project gives back for these arguments. */
  #follow({ node, file, env }: Extract<Value, { is: "function" }>, given: Value[][]): Value[] {
    if (this.#depth >= DEEPEST) return this.#giveUp();
    this.followed.add(file.path);
    const inside = new Map(env);
    const scope = file.scope(node);
    for (const binding of scope.names.values()) {
      if (binding.parameter?.owner !== node) continue;
      const { index, steps } = binding.parameter;
      const own = given[index];
      const otherwise = binding.sources.flatMap((source) => this.#value(source.node, file, env));
      inside.set(binding, own ? [...this.#into(own, steps), ...(own.length ? [] : otherwise)] : otherwise);
    }
    this.#depth++;
    const body = node.body as Node;
    const results = body.type === "BlockStatement" ? returned(body).flatMap((one) => this.#value(one, file, inside)) : this.#value(body, file, inside);
    this.#depth--;
    return results;
  }
}

/** Whether other files can get at a function, also under another name or in a CommonJS file. */
const exportsIt = ({ exports, program }: Code, name: string): boolean =>
  [...exports.names.values()].some((one) => one.binding?.name === name || nameOf(one.node) === name || nameOf(one.node?.id) === name || one.node?.type === "ObjectExpression") || !(program.body as Node[]).some(({ type }) => type.startsWith("Export"));

/** `prisma.user.findMany()`, and in Prisma 8 `db.orm.public.user.where().first()`. */
function isQuery(object: Node, method: string): boolean {
  if (/^find(First|Unique|Many)(OrThrow)?$/.test(method)) return isMember(bare(object));
  if (!/^(first|all|firstOrThrow|find|findMany)$/.test(method)) return false;
  for (let at = bare(object); isCall(at) || isMember(at); at = bare((isCall(at) ? at.callee : at.object) as Node)) if (isMember(at) && propertyOf(at) === "orm") return true;
  return false;
}

/** Keep the first place where a state was used. The conditions around it say when that happens. */
const used = (node: Node, values: Value[], file: Code): Value[] => values.map((one) => (one.is === "state" && !one.used ? { ...one, used: { node, file } } : one));

/** When the code chooses between schemas, only what they have in common is certain. */
function chosen(values: Value[]): Value[] {
  const schemas = values.flatMap((one) => (one.is === "schema" ? [one.schema] : []));
  if (!schemas.length || values.length < 2) return values;
  // A choice that cannot be read counts as another limit.
  const hidden = values.some((one) => one.is === "unknown") ? [{ type: "unclear" } as const] : [];
  return [{ is: "schema", schema: oneOf([...schemas, ...hidden]) }, ...values.filter((one) => one.is !== "schema" && one.is !== "unknown")];
}

/** The code after each `return` of a function, without those of functions inside it. */
function returned(body: Node): Node[] {
  const found: Node[] = [];
  const visit = (node: Node): void => {
    if (isFunction(node)) return;
    if (node.type === "ReturnStatement" && isNode(node.argument)) found.push(node.argument);
    children(node).forEach(visit);
  };
  visit(body);
  return found;
}

/** The schemas that a field can have. In a union, each option can have its own. */
function fieldsOf(schema: Schema, name: string): Schema[] {
  if (schema.type === "union") return schema.options.flatMap((one) => fieldsOf(one, name));
  if (schema.type === "object") return schema.fields.has(name) ? [schema.fields.get(name)!] : [];
  if (schema.type === "list" && /^\d+$/.test(name)) return [schema.item];
  return schema.type === "unclear" ? [schema] : [];
}

/** The same value from several places counts once. Without this, long chains of names would grow without an end. */
function unique(values: Value[]): Value[] {
  if (values.length < 2) return values;
  const seen = new Set<unknown>();
  return values.filter((one) => {
    const key = one.is === "data" || one.is === "schema" ? one.schema : one.is === "unknown" ? "unknown" : one;
    return !seen.has(key) && seen.add(key);
  });
}
