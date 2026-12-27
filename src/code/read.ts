import { parse, type ParserPlugin } from "@babel/parser";

export type Node = { type: string; start: number; end: number; loc: { start: { line: number } } } & Record<string, unknown>;

/** Read JavaScript or TypeScript as a tree. Nothing is run. */
export function read(path: string, text: string): Node {
  const typed = /\.[cm]?ts$/.test(path);
  const plugins: ParserPlugin[] = ["decorators-legacy", ...((typed ? ["typescript"] : /\.tsx$/.test(path) ? ["typescript", "jsx"] : ["flow", "jsx"]) as ParserPlugin[])];
  const file = parse(text, {
    sourceType: "unambiguous",
    plugins,
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowSuperOutsideMethod: true,
    allowUndeclaredExports: true,
  });
  return file.program as unknown as Node;
}

export const isNode = (value: unknown): value is Node => typeof (value as Node | null)?.type === "string";

/** Parts of a node that are not code. */
const OTHER = new Set(["loc", "extra", "errors", "leadingComments", "innerComments", "trailingComments"]);

const CHILDREN = Symbol("children");

/** The parts of a piece of code. They are needed several times, so they are kept. */
export function children(node: Node & { [CHILDREN]?: Node[] }): Node[] {
  const known = node[CHILDREN];
  if (known) return known;
  const found: Node[] = [];
  for (const key in node) {
    const value = node[key];
    if (typeof value !== "object" || value === null || OTHER.has(key)) continue;
    if (!Array.isArray(value)) isNode(value) && found.push(value);
    else for (const one of value) if (isNode(one)) found.push(one);
  }
  return (node[CHILDREN] = found);
}

/** A plain name, also when it is written as a text: `a`, `"a"` or `<a`. */
export function nameOf(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier" || node.type === "JSXIdentifier") return node.name as string;
  if (node.type === "StringLiteral" || node.type === "NumericLiteral") return String(node.value);
  return undefined;
}

/** The name after the dot in `a.name` or `a["name"]`. */
export function propertyOf(node: Node): string | undefined {
  const property = node.property as Node;
  return node.computed && !/^(String|Numeric)Literal$/.test(property.type) ? undefined : nameOf(property);
}

export type Member = Node & { object: Node; property: Node };
export type Call = Node & { callee: Node; arguments: Node[] };
export const isMember = (node: unknown): node is Member => isNode(node) && /^(Optional)?MemberExpression$/.test(node.type);
export const isCall = (node: unknown): node is Call => isNode(node) && /^(Optional)?CallExpression$/.test(node.type);
export const isFunction = (node: Node): boolean => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(node.type);

/** Wrappers that do not change the value. */
const WRAPPER = /^(TSAsExpression|TSSatisfiesExpression|TSNonNullExpression|TSTypeAssertion|TypeCastExpression|ParenthesizedExpression|AwaitExpression|ChainExpression)$/;
export function bare(node: Node): Node {
  let inner = node;
  while (WRAPPER.test(inner.type)) inner = (inner.expression ?? inner.argument) as Node;
  return inner;
}

/** Every node of a tree, from the outside to the inside. */
export function* walk(node: Node): Generator<Node> {
  const waiting = [node];
  while (waiting.length) {
    const next = waiting.pop()!;
    yield next;
    const inner = children(next);
    for (let i = inner.length - 1; i >= 0; i--) waiting.push(inner[i]!);
  }
}
