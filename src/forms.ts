import { conditions, exclude } from "./code/conditions.js";
import type { Code, Project } from "./code/project.js";
import { bare, isCall, isFunction, isMember, isNode, nameOf, propertyOf, walk, type Call, type Node } from "./code/read.js";
import type { Value, Values } from "./code/values.js";
import { textsIn } from "./guards.js";
import type { Max, Place, Schema, TextSchema } from "./zod.js";

/** A place where a user types a text. */
export interface Input extends Place {
  /** Its name in the form, when it has one. */
  name?: string;
  /** The component or form around it, such as `TicketForm`. */
  form?: string;
  max: Max;
  why?: string;
}

/** An input, and the field of a schema that checks what was typed there. */
export interface Link {
  input: Input;
  text: TextSchema;
}

export const FORM = /\.[jt]sx$/;
const INPUTS = /^(input|textarea|Input|Textarea|TextArea|TextField|TextInput|InputText|InputTextarea)$/;
/** Inputs in which nobody types a free text. */
const OTHER_TYPES = /^(checkbox|radio|number|date|datetime-local|time|month|week|file|hidden|range|color|button|submit|reset|image)$/;

const attribute = (element: Node, name: string): Node | undefined => {
  const found = (element.attributes as Node[]).find((one) => one.type === "JSXAttribute" && nameOf(one.name) === name)?.value;
  return isNode(found) && found.type === "JSXExpressionContainer" ? (found.expression as Node) : isNode(found) ? found : undefined;
};

interface Found {
  input: Input;
  element: Node;
  /** What `useState` keeps for it, as in `value={form.title}`. */
  state?: string;
}

/** All inputs for text in a file. */
function inputsIn(file: Code, values: Values): Found[] {
  const found: Found[] = [];
  for (const element of walk(file.program)) {
    if (element.type !== "JSXOpeningElement") continue;
    const tag = nameOf(element.name) ?? "";
    const limit = attribute(element, "maxLength");
    if (!limit && !INPUTS.test(tag)) continue;
    const type = attribute(element, "type");
    if (type?.type === "StringLiteral" && OTHER_TYPES.test(type.value as string)) continue;
    let max: Max = "none";
    let why: string | undefined;
    if (limit) {
      max = limit.type === "StringLiteral" ? (/^\d+$/.test(limit.value as string) ? Number(limit.value) : "unclear") : (values.number(limit, file) ?? "unclear");
      if (max === "unclear") why = "the number is not in the code";
    } else if (limitsItself(element)) [max, why] = ["unclear", "the input may limit it in code"];
    const value = attribute(element, "value");
    const states = value ? values.of(value, file).filter((one) => one.is === "state") : [];
    const name = fieldName(element, file);
    const form = formAround(element, file);
    found.push({
      element,
      input: { file: file.path, line: (limit ?? element).loc.start.line, max, ...(name && { name }), ...(form && { form }), ...(why && { why }) },
      ...(states.length === 1 && { state: stateKey(states[0]!) }),
    });
  }
  return found;
}

const stateIds = new WeakMap<Node, number>();
let lastId = 0;
function stateKey(value: Extract<Value, { is: "state" }>): string {
  if (!stateIds.has(value.node)) stateIds.set(value.node, ++lastId);
  return `${stateIds.get(value.node)}${value.path}`;
}

/** `onChange={(e) => setTitle(e.target.value.slice(0, 80))}`, or attributes that come from elsewhere. */
function limitsItself(element: Node): boolean {
  if ((element.attributes as Node[]).some((one) => one.type === "JSXSpreadAttribute" && !/^(field|register)$/.test(nameOf(one.argument) ?? (isCall(one.argument) ? (nameOf(one.argument.callee) ?? "") : "")))) return true;
  const change = attribute(element, "onChange");
  return change !== undefined && [...walk(change)].some((node) => node.type === "Identifier" && /^(slice|substring|substr|length)$/.test(node.name as string));
}

/** `name="title"`, `{...register("title")}`, or the name of the `<FormField>` around it. */
function fieldName(element: Node, file: Code): string | undefined {
  const own = attribute(element, "name");
  if (own?.type === "StringLiteral") return own.value as string;
  for (const one of element.attributes as Node[]) {
    const call = one.type === "JSXSpreadAttribute" ? (one.argument as Node) : undefined;
    const [first] = isCall(call) ? call.arguments : [];
    if (isCall(call) && (nameOf(call.callee) ?? (isMember(call.callee) ? propertyOf(call.callee) : "")) === "register" && first?.type === "StringLiteral") return first.value as string;
  }
  for (let at = file.parent(file.parent(element)!); at; at = file.parent(at)) {
    if (at.type !== "JSXElement") continue;
    const outer = at.openingElement as Node;
    const name = attribute(outer, "name");
    if (name?.type === "StringLiteral" && /Field|Controller|Item|Control/.test(nameOf(outer.name) ?? (outer.name as Node).type)) return name.value as string;
  }
  return undefined;
}

/** The outermost component around an input. */
function formAround(element: Node, file: Code): string | undefined {
  let name: string | undefined;
  for (let at = file.parent(element); at; at = file.parent(at)) {
    if (!isFunction(at)) continue;
    let holder = file.parent(at);
    // `memo(function ...)` and `forwardRef((props, ref) => ...)`
    while (isCall(holder)) holder = file.parent(holder);
    const own = nameOf(at.id) ?? (holder?.type === "VariableDeclarator" ? nameOf(holder.id) : undefined);
    if (own && /^[A-Z]/.test(own)) name = own;
  }
  return name;
}

/** Find the inputs of a file, and follow what the user types to the schemas that check it. */
export function linksIn(file: Code, values: Values, routes: Routes): { inputs: Input[]; links: Link[] } {
  const inputs = inputsIn(file, values);
  if (!inputs.length) return { inputs: [], links: [] };
  const links: Link[] = [];
  const link = (one: Found, schema: Schema): void => {
    for (const text of textsIn(schema)) if (text.place) links.push({ input: one.input, text });
  };

  // React Hook Form: `useForm({ resolver: zodResolver(schema) })`
  for (const call of file.calls("zodResolver") as Call[]) {
    const [schema] = call.arguments[0] ? values.of(call.arguments[0], file).filter((one) => one.is === "schema") : [];
    const around = component(call, file);
    if (!schema) continue;
    for (const one of inputs) {
      if (!one.input.name || component(one.element, file) !== around) continue;
      const data = one.input.name.split(".").reduce((at, step) => values.member(at, step), [{ is: "data", schema: schema.schema }] as Value[]);
      for (const field of data) if (field.is === "data") link(one, field.schema);
    }
  }

  // `fetch("/api/tickets", { method: "POST", body: JSON.stringify({ title }) })`
  const typed = Map.groupBy(inputs.filter(({ state }) => state), ({ state }) => state!);
  if (!typed.size) return { inputs: inputs.map(({ input }) => input), links };
  for (const call of walk(file.program)) {
    if (!isCall(call)) continue;
    for (const { schema, sent } of [...sentTo(call, file, values, routes), ...checkedHere(call, file, values)]) {
      for (const [name, field] of fieldsOf(schema)) {
        for (const value of values.member(sent, name)) if (value.is === "state") for (const one of shownWith(value, typed.get(stateKey(value)) ?? [], file)) link(one, field);
      }
    }
  }
  return { inputs: inputs.map(({ input }) => input), links };
}

/**
 * One state can be behind several inputs, such as a reason and a reference in the same dialog.
 * Then only those count that are on the screen when it is sent. When none is, as in a form
 * with several steps, all of them count.
 */
function shownWith({ used }: Extract<Value, { is: "state" }>, inputs: Found[], file: Code): Found[] {
  if (!used || inputs.length < 2) return inputs;
  const sent = conditions(used.node, used.file);
  const shown = inputs.filter(({ element }) => !exclude(sent, conditions(element, file)));
  return shown.length ? shown : inputs;
}

const fieldsOf = (schema: Schema): [string, Schema][] => (schema.type === "object" ? [...schema.fields] : schema.type === "union" ? schema.options.flatMap(fieldsOf) : []);

function component(node: Node, file: Code): Node | undefined {
  let found: Node | undefined;
  for (let at = file.parent(node); at; at = file.parent(at)) if (isFunction(at)) found = at;
  return found;
}

interface Sent {
  schema: Schema;
  sent: Value[];
}

/** `schema.safeParse({ title })` in the form itself. */
function checkedHere(call: Call, file: Code, values: Values): Sent[] {
  const [argument] = call.arguments;
  if (!argument || !isMember(call.callee) || !/^(safeP|p)arse(Async)?$/.test(propertyOf(call.callee) ?? "")) return [];
  const sent = values.of(argument, file);
  return values.of(call.callee.object, file).flatMap((one) => (one.is === "schema" ? [{ schema: one.schema, sent }] : []));
}

function sentTo(call: Call, file: Code, values: Values, routes: Routes): Sent[] {
  const [target, options] = call.arguments;
  const address = target && addressOf(target, file, values);
  if (!address || !options) return [];
  const callee = bare(call.callee);
  const verb = /^(post|put|patch)$/i.exec((isMember(callee) ? propertyOf(callee) : "") ?? "")?.[1]?.toUpperCase();
  const given = values.of(options, file);
  // `axios.post(address, data)` has the data itself.
  const body = verb ? given : values.member(given, "body");
  const methods = verb ? [verb] : values.member(given, "method").flatMap((one) => (one.is === "text" ? [one.text.toUpperCase()] : []));
  return routes.schemas(address, methods, file.path).map((schema) => ({ schema, sent: body }));
}

/** The part from `/api/` of an address. `${id}` in it becomes `*`. */
function addressOf(node: Node, file: Code, values: Values): string | undefined {
  const code = bare(node);
  let text: string | undefined;
  if (code.type === "StringLiteral") text = code.value as string;
  else if (code.type === "TemplateLiteral") text = (code.quasis as { value: { cooked: string } }[]).map(({ value }) => value.cooked).join("*");
  else if (code.type === "ConditionalExpression") return addressOf(code.consequent as Node, file, values) ?? addressOf(code.alternate as Node, file, values);
  else if (code.type === "Identifier") {
    const [source] = file.find(code.name as string, code)?.sources ?? [];
    return source && !source.steps.length && /Literal$|^Conditional/.test(source.node.type) ? addressOf(source.node, file, values) : undefined;
  }
  return /(?:^|[^\w])(\/api\/[^?#]*)/.exec(text ?? "")?.[1];
}

/** The API routes of Next.js, which are found by their file names. */
export class Routes {
  readonly #routes: { file: string; steps: string[] }[] = [];
  readonly #schemas = new Map<string, Schema[]>();

  constructor(
    readonly project: Project,
    readonly values: Values,
  ) {
    for (const file of project.texts.keys()) {
      const [, path] = /(?:^|\/)app\/(.*)\/route\.[cm]?[jt]sx?$/.exec(file) ?? /(?:^|\/)pages\/(api\/.*?)(?:\/index)?\.[cm]?[jt]sx?$/.exec(file) ?? [];
      // Folders such as `(admin)` are not in the address.
      if (path) this.#routes.push({ file, steps: path.split("/").filter((step) => !/^\(.*\)$/.test(step)) });
    }
  }

  /** The schemas that check what is sent to an address. */
  schemas(address: string, methods: string[], from: string): Schema[] {
    const wanted = address.split("/").filter(Boolean);
    const score = ({ steps, file }: { steps: string[]; file: string }): number => {
      const open = steps.at(-1)?.startsWith("[...") || steps.at(-1)?.startsWith("[[...");
      if (open ? wanted.length < steps.length - 1 : wanted.length !== steps.length) return -1;
      const fits = steps.every((step, i) => step.startsWith("[") || step === wanted[i] || (wanted[i] !== undefined && wanted[i].includes("*") && wanted[i] !== "*" && step.startsWith(wanted[i].split("*")[0]!) && !step.startsWith("[")));
      // The same address can exist in several apps of one repo.
      return fits ? steps.filter((step, i) => step === wanted[i]).length * 1000 - (open ? 500 : 0) + shared(file, from) : -1;
    };
    const [best] = this.#routes.map((route) => ({ route, points: score(route) })).filter(({ points }) => points >= 0).sort((a, b) => b.points - a.points);
    if (!best) return [];
    const names = best.route.file.includes("/route.") ? methods : ["default"];
    return names.flatMap((name) => this.#used(best.route.file, name));
  }

  /** The schemas that a route uses in one of its functions. */
  #used(path: string, name: string): Schema[] {
    const key = `${path}\0${name}`;
    const known = this.#schemas.get(key);
    if (known) return known;
    const file = this.project.code(path);
    const target = file?.exports.names.get(name);
    const node = target?.node ?? target?.binding?.sources[0]?.node;
    const found = new Set<Schema>();
    if (file && node) {
      for (const call of walk(node)) {
        if (!isCall(call)) continue;
        for (const part of [...(isMember(call.callee) && /arse(Async)?$/.test(propertyOf(call.callee) ?? "") ? [call.callee.object] : []), ...call.arguments]) {
          if (/Identifier|Member/.test(part.type)) for (const one of this.values.of(part, file)) if (one.is === "schema" && fieldsOf(one.schema).length) found.add(one.schema);
        }
      }
    }
    this.#schemas.set(key, [...found]);
    return [...found];
  }
}

function shared(a: string, b: string): number {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
}

