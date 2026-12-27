import type { Code } from "./code/project.js";
import { bare, children, isCall, isMember, isNode, nameOf, propertyOf, walk, type Node } from "./code/read.js";
import type { Values } from "./code/values.js";
import { keyOf, type Schema, type TextSchema } from "./zod.js";

/** Calls that say nothing about the length of a text. */
const HARMLESS = /^(Boolean|String|isEmpty|isNil|isString|isNaN|trim)$/;
const COMPARES = /^[<>]=?$|^[!=]==?$/;

/**
 * Find texts that the code checks by itself, such as `if (!isColor(text)) return` or `if (text.length > 80)`.
 * How long they can be is then not known without running the code.
 */
export function checkedByHand(file: Code, values: Values): Set<string> {
  const found = new Set<string>();
  const add = (node: Node | undefined): void => {
    if (!node || /Literal$|Function/.test(node.type)) return;
    for (const one of values.of(node, file)) if (one.is === "data") for (const text of textsIn(one.schema)) found.add(keyOf(text));
  };
  /** What a query looks for: `findFirst({ where: { slug } })`. */
  const addWanted = (query: Node | undefined): void => {
    const code = query && bare(query);
    if (!isCall(code) || !isMember(code.callee) || !/^find(First|Unique)(OrThrow)?$/.test(propertyOf(code.callee) ?? "")) return;
    const [options] = code.arguments as Node[];
    const where = options?.type === "ObjectExpression" ? (options.properties as Node[]).find((one) => nameOf(one.key) === "where") : undefined;
    if (isNode(where?.value)) for (const part of walk(where.value)) if (part.type === "ObjectProperty" && isNode(part.value) && /Identifier|Member/.test(part.value.type)) add(part.value);
  };
  /** `inCondition` is true for code that decides what runs next. */
  const visit = (node: Node, inCondition: boolean): void => {
    const code = bare(node);
    // `if (!workspace) throw ...` after looking for it: the text has to be that of a row.
    if (code.type === "IfStatement" && stops(code.consequent as Node)) {
      for (const part of walk(code.test as Node)) {
        const missing = part.type === "UnaryExpression" && part.operator === "!" ? bare(part.argument as Node) : undefined;
        if (missing?.type === "Identifier") for (const { node, steps } of file.find(missing.name as string, missing)?.sources ?? []) if (!steps.length) addWanted(node);
      }
    }
    if (isCall(code) && isMember(code.callee) && /OrThrow$/.test(propertyOf(code.callee) ?? "")) addWanted(code);
    if (/^(If|While)Statement$/.test(code.type) || code.type === "ConditionalExpression") {
      visit(code.test as Node, true);
      for (const part of children(code)) if (part !== code.test) visit(part, false);
      return;
    }
    if (code.type === "LogicalExpression" || (code.type === "UnaryExpression" && code.operator === "!")) {
      for (const part of children(code)) visit(part, inCondition || code.type === "UnaryExpression");
      return;
    }
    if (code.type === "BinaryExpression" && COMPARES.test(code.operator as string)) {
      for (const [side, other] of [[code.left, code.right], [code.right, code.left]] as Node[][]) {
        const text = bare(side!);
        // `text.length > 0` only asks whether there is one.
        const small = other!.type === "NumericLiteral" && (other!.value as number) <= 1;
        if (isMember(text) && propertyOf(text) === "length" && !small) add(text.object as Node);
      }
    }
    if (code.type === "BinaryExpression" && code.operator === "in") add(code.left as Node);
    // `PRICES[plan]` only has a value for the plans in the list.
    if (isMember(code) && code.computed) add(code.property as Node);
    if (isCall(code)) {
      const callee = bare(code.callee as Node);
      const name = (isMember(callee) ? propertyOf(callee) : nameOf(callee)) ?? "";
      if ((inCondition && !HARMLESS.test(name)) || /^(includes|has|test|indexOf|assert\w*)$/.test(name)) {
        for (const argument of code.arguments as Node[]) add(argument);
        if (isMember(callee) && /^(match|matchAll|search)$/.test(name)) add(callee.object as Node);
      }
    }
    for (const part of children(code)) visit(part, false);
  };
  visit(file.program, false);
  return found;
}

/** Whether nothing after this runs, and nothing is saved in it. */
function stops(node: Node): boolean {
  const last = node.type === "BlockStatement" ? (node.body as Node[]).at(-1) : node;
  return /^(Throw|Return)Statement$/.test(last?.type ?? "") && ![...walk(node)].some((one) => isMember(one) && /^(create|upsert)/.test(propertyOf(one) ?? ""));
}

export const textsIn = (schema: Schema): TextSchema[] => (schema.type === "text" ? [schema] : schema.type === "union" ? schema.options.flatMap(textsIn) : []);
