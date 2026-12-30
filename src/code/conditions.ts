import type { Code } from "./project.js";
import { bare, isMember, isNode, nameOf, propertyOf, type Node } from "./read.js";
import type { Binding } from "./scopes.js";

/** Something that is true where a piece of code runs: `kind` is "edit", or `open` is not empty. */
interface Fact {
  about: string;
  /** Not there when the code only asks whether there is a value. */
  value?: string;
  holds: boolean;
}

const ids = new WeakMap<Binding, number>();
let lastId = 0;

/** `kind` or `row.kind`, as long as it gets its value in one place. */
function subject(node: Node, file: Code): string | undefined {
  const code = bare(node);
  if (isMember(code)) {
    const [object, name] = [subject(code.object, file), propertyOf(code)];
    return object === undefined || name === undefined ? undefined : `${object}.${name}`;
  }
  const binding = code.type === "Identifier" ? file.find(code.name as string, code) : undefined;
  if (!binding || binding.sources.length > 1) return undefined;
  if (!ids.has(binding)) ids.set(binding, ++lastId);
  return String(ids.get(binding));
}

function factsOf(test: Node, holds: boolean, file: Code): Fact[] {
  const node = bare(test);
  if (node.type === "UnaryExpression" && node.operator === "!") return factsOf(node.argument as Node, !holds, file);
  if (node.type === "LogicalExpression") {
    // Of `a && b` that is false, nobody knows which part is false.
    return node.operator === (holds ? "&&" : "||") ? [...factsOf(node.left as Node, holds, file), ...factsOf(node.right as Node, holds, file)] : [];
  }
  if (node.type === "BinaryExpression") {
    const equal = /^===?$/.test(node.operator as string);
    if (!equal && !/^!==?$/.test(node.operator as string)) return [];
    const [left, right] = [bare(node.left as Node), bare(node.right as Node)];
    const [text, other] = right.type === "StringLiteral" ? [right, left] : [left, right];
    const about = text.type === "StringLiteral" ? subject(other, file) : undefined;
    return about === undefined ? [] : [{ about, value: nameOf(text)!, holds: equal === holds }];
  }
  const about = subject(node, file);
  return about === undefined ? [] : [{ about, holds }];
}

/** What the conditions around a piece of code say: `a ? b : c`, `a && b` and `if (a) b; else c;`. */
export function conditions(node: Node, file: Code): Fact[] {
  const facts: Fact[] = [];
  for (let [inner, at] = [node, file.parent(node)]; at; [inner, at] = [at, file.parent(at)]) {
    if (at.type === "ConditionalExpression" || at.type === "IfStatement") {
      if (inner !== at.test && isNode(at.test)) facts.push(...factsOf(at.test, inner === at.consequent, file));
    } else if (at.type === "LogicalExpression" && inner === at.right && at.operator !== "??") facts.push(...factsOf(at.left as Node, at.operator === "&&", file));
  }
  return facts;
}

/** Whether two pieces of code can never run in the same state. */
export const exclude = (a: Fact[], b: Fact[]): boolean =>
  a.some((one) => b.some((other) => one.about === other.about && (one.value === other.value ? one.holds !== other.holds : one.holds && other.holds && one.value !== undefined && other.value !== undefined)));
