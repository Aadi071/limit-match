import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { Input } from "./forms.js";

type HtmlNode = DefaultTreeAdapterTypes.Node;

/** The inputs of an HTML page. The form around them gives them a subject, by its id, name or address. */
export function inputsInHtml(path: string, text: string): Input[] {
  const found: Input[] = [];
  const visit = (node: HtmlNode, form: string | undefined): void => {
    let around = form;
    if ("tagName" in node) {
      const given = (name: string): string | undefined => node.attrs.find((one) => one.name === name)?.value;
      if (node.tagName === "form") around = given("id") ?? given("name") ?? given("action")?.split(/[?#]/)[0]!.split("/").filter(Boolean).at(-1);
      const name = given("name");
      const typed = node.tagName === "textarea" || (node.tagName === "input" && /^(text|search|url|tel|email|password)$/i.test(given("type") ?? "text"));
      if (typed && name) {
        const limit = given("maxlength");
        found.push({ file: path, line: node.sourceCodeLocation?.startLine ?? 1, name, max: limit === undefined ? "none" : /^\d+$/.test(limit) ? Number(limit) : "unclear", ...(around && { form: around }), ...(limit !== undefined && !/^\d+$/.test(limit) && { why: "the number is not in the page" }) });
      }
      if ("content" in node) visit(node.content, around);
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child, around);
  };
  visit(parse(text, { sourceCodeLocationInfo: true }), undefined);
  return found;
}
