import { bare, children, isCall, isFunction, isMember, isNode, nameOf, propertyOf, type Node } from "./read.js";

/** One step into a value: a field, a place in a list, or everything except some fields (`...rest`). */
export type Step = string | number | { without: string[] };

/** A piece of code that gives a name its value, and the steps from there to the name. */
export interface Source {
  node: Node;
  steps: Step[];
}

/** What a name stands for. */
export interface Binding {
  name: string;
  /** All code that can give it a value. A name with none has a value that is only known when the code runs. */
  sources: Source[];
  /** Where an import comes from. The name is "default" or "*" for the two other kinds of import. */
  from?: { path: string; name: string };
  /** For a parameter: the function, its place in the list, and the steps into it. */
  parameter?: { owner: Node; index: number; steps: Step[]; type?: Node };
  /** For `type A = ...` and `interface A`. */
  type?: Node;
  /** Fields that get a value later, as in `data.name = x` and `Object.assign(data, x)`. */
  fields: { name?: string; node: Node }[];
}

export interface Scope {
  names: Map<string, Binding>;
  /** Types have their own names: `const User` and `type User` can both exist. */
  types: Map<string, Binding>;
  parent?: Scope;
  /** `var` belongs to the closest one of these. */
  outer: boolean;
}

export interface Scopes {
  /** The scope that a piece of code opens. */
  of: Map<Node, Scope>;
  parents: Map<Node, Node>;
  top: Scope;
}

const BLOCK = /^(BlockStatement|For(In|Of)?Statement|SwitchStatement|CatchClause|Class(Declaration|Expression)|StaticBlock|TSModuleBlock|Program)$/;

export function lookUp(name: string, scope: Scope | undefined, kind: "names" | "types" = "names"): Binding | undefined {
  for (let at = scope; at; at = at.parent) if (at[kind].has(name)) return at[kind].get(name);
  return undefined;
}

/** All names in a pattern, such as `a` and `b` in `{ a, x: [b = 1] }`, with the steps to each. */
function* namesIn(pattern: unknown, steps: Step[] = [], otherwise?: Node): Generator<{ name: string; steps: Step[]; otherwise?: Node; type?: Node }> {
  if (!isNode(pattern)) return;
  switch (pattern.type) {
    case "Identifier": {
      const type = (pattern.typeAnnotation as Node | undefined)?.typeAnnotation;
      yield { name: pattern.name as string, steps, ...(otherwise && { otherwise }), ...(isNode(type) && { type }) };
      return;
    }
    case "ObjectPattern": {
      const known: string[] = [];
      for (const part of pattern.properties as Node[]) {
        if (part.type === "RestElement") yield* namesIn(part.argument, [...steps, { without: known }]);
        else {
          const key = part.computed ? undefined : nameOf(part.key);
          if (key === undefined) continue;
          known.push(key);
          yield* namesIn(part.value, [...steps, key]);
        }
      }
      return;
    }
    case "ArrayPattern":
      for (const [i, part] of (pattern.elements as unknown[]).entries()) if (isNode(part) && part.type !== "RestElement") yield* namesIn(part, [...steps, i]);
      return;
    case "AssignmentPattern":
      yield* namesIn(pattern.left, steps, pattern.right as Node);
      return;
    case "TSParameterProperty":
      yield* namesIn(pattern.parameter, steps, otherwise);
  }
}

/** Find what every name in a file stands for. */
export function scopesOf(program: Node): Scopes {
  const of = new Map<Node, Scope>();
  const parents = new Map<Node, Node>();

  const declare = (scope: Scope, name: string, value: Partial<Binding> = {}): void => {
    const known = scope.names.get(name);
    // Two functions of one name are overloads in TypeScript. The one with code comes last.
    if (known) known.sources.push(...(value.sources ?? []));
    else scope.names.set(name, { name, sources: [], fields: [], ...value });
  };

  const collect = (node: Node, around?: Scope): void => {
    let scope = around!;
    if (isFunction(node) || BLOCK.test(node.type)) {
      scope = { names: new Map(), types: new Map(), ...(around && { parent: around }), outer: isFunction(node) || node.type === "Program" };
      of.set(node, scope);
    }
    switch (node.type) {
      case "VariableDeclaration": {
        let target = scope;
        if (node.kind === "var") while (!target.outer) target = target.parent!;
        const loop = parents.get(node);
        const each = loop?.type === "ForOfStatement" && loop.left === node ? (loop.right as Node) : undefined;
        for (const { id, init } of node.declarations as { id: Node; init?: Node | null }[]) {
          const from = each ?? init;
          for (const { name, steps, otherwise } of namesIn(id, each ? [0] : [])) {
            declare(target, name, { sources: [...(from ? [{ node: from, steps }] : []), ...(otherwise ? [{ node: otherwise, steps: [] }] : [])] });
          }
        }
        break;
      }
      case "ImportDeclaration":
        for (const one of node.specifiers as Node[]) {
          const name = one.type === "ImportSpecifier" ? nameOf(one.imported)! : one.type === "ImportDefaultSpecifier" ? "default" : "*";
          const binding: Binding = { name: nameOf(one.local)!, sources: [], fields: [], from: { path: (node.source as Node).value as string, name } };
          scope.names.set(binding.name, binding);
          scope.types.set(binding.name, binding);
        }
        break;
      case "FunctionDeclaration":
      case "ClassDeclaration":
        if (node.id) declare(around!, nameOf(node.id)!, { sources: [{ node, steps: [] }] });
        break;
      case "CatchClause":
        for (const { name } of namesIn(node.param)) declare(scope, name);
        break;
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
        scope.types.set(nameOf(node.id)!, { name: nameOf(node.id)!, sources: [], fields: [], type: (node.typeAnnotation ?? node.body) as Node });
        break;
      case "TSEnumDeclaration":
        declare(scope, nameOf(node.id)!);
    }
    if (isFunction(node)) {
      for (const [index, parameter] of (node.params as Node[]).entries()) {
        const pattern = parameter.type === "AssignmentPattern" ? (parameter.left as Node) : parameter;
        const type = (pattern.typeAnnotation as Node | undefined)?.typeAnnotation;
        for (const { name, steps, otherwise } of namesIn(parameter)) {
          declare(scope, name, {
            parameter: { owner: node, index, steps, ...(isNode(type) && { type }) },
            ...(otherwise && { sources: [{ node: otherwise, steps: [] }] }),
          });
        }
      }
    }
    for (const child of children(node)) {
      parents.set(child, node);
      collect(child, scope);
    }
  };
  collect(program);

  // Values that a name or one of its fields gets later.
  const assign = (node: Node, around?: Scope): void => {
    const scope = of.get(node) ?? around;
    if (node.type === "AssignmentExpression" && /^(=|\|\|=|\?\?=)$/.test(node.operator as string)) {
      const left = bare(node.left as Node);
      if (isMember(left)) {
        const object = bare(left.object as Node);
        const binding = object.type === "Identifier" ? lookUp(object.name as string, scope) : undefined;
        const name = propertyOf(left);
        if (binding && name !== undefined) binding.fields.push({ name, node: node.right as Node });
      } else {
        for (const { name, steps } of namesIn(left)) lookUp(name, scope)?.sources.push({ node: node.right as Node, steps });
      }
    }
    if (isCall(node) && isMember(node.callee) && nameOf(node.callee.object) === "Object" && propertyOf(node.callee) === "assign") {
      const [target, ...others] = node.arguments as Node[];
      const binding = target?.type === "Identifier" ? lookUp(target.name as string, scope) : undefined;
      if (binding) binding.fields.push(...others.map((other) => ({ node: other })));
    }
    // `for (...; i++)` and `+=` give a value that is not in the code.
    if (node.type === "UpdateExpression" || (node.type === "AssignmentExpression" && !/^(=|\|\|=|\?\?=)$/.test(node.operator as string))) {
      const target = nameOf(node.argument ?? node.left);
      if (target) lookUp(target, scope)?.sources.push({ node, steps: [] });
    }
    for (const child of children(node)) assign(child, scope);
  };
  assign(program);
  return { of, parents, top: of.get(program)! };
}
