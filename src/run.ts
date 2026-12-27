import path from "node:path/posix";
import { CODE, Project, type Code } from "./code/project.js";
import { bare, isCall, isMember, isNode, nameOf, propertyOf, walk, type Node } from "./code/read.js";
import { Values } from "./code/values.js";
import { compare, type Facts, type Named, type Outcome } from "./compare.js";
import { CONFIG_FILE, parseConfig, skipper, type Config } from "./config.js";
import { FORM, linksIn, Routes } from "./forms.js";
import { commitOf, findRoot, listFiles, movedFiles, pullRequestBase, readFiles, splitPoint, type PullRequest } from "./git.js";
import { checkedByHand, textsIn } from "./guards.js";
import { inputsInHtml } from "./html.js";
import { readModels } from "./prisma.js";
import type { Finding, LimitSource, Report } from "./types.js";
import { flowsIn, WRITES } from "./writes.js";
import type { Schema, TextSchema } from "./zod.js";

export interface Options {
  /** Any folder in the repo. */
  dir: string;
  /** Only report what is new since this branch, tag or commit. */
  base?: string;
  /** Branch, tag or commit to check. Default: the working folder, with uncommitted changes. */
  head?: string;
  pullRequest?: PullRequest;
  /** Sources to read next to the built-in ones. */
  plugins?: LimitSource[];
}

const SETTINGS = /(^|\/)((ts|js)config[^/]*\.json|package\.json|prisma\.config\.[cm]?[jt]s)$/;
const HTML = /\.html?$/;
const HAS_INPUT = /maxLength|<(input|textarea|Input|Textarea|TextArea|TextField|TextInput|InputText|InputTextarea)\b/;
const HAS_SCHEMA = /\b(object|strictObject|looseObject|extend|safeExtend|merge|pick|omit)\s*\(/;

export async function check({ dir, base, head, pullRequest, plugins = [] }: Options): Promise<Report> {
  const root = await findRoot(dir);
  const headCommit = head === undefined ? undefined : await commitOf(root, head);
  const baseCommit = base !== undefined ? await splitPoint(root, await commitOf(root, base), headCommit ?? "HEAD") : pullRequest ? await pullRequestBase(root, pullRequest) : undefined;

  const entries = await listFiles(root, headCommit);
  let settings: string | undefined;
  await readFiles(root, entries.filter(({ file }) => file === CONFIG_FILE), (_, text) => (settings = text));
  const config = parseConfig(settings);
  const skip = skipper(config);
  const wanted = (file: string): boolean => !skip(file) && (CODE.test(file) || file.endsWith(".prisma") || SETTINGS.test(file) || HTML.test(file) || plugins.some((plugin) => plugin.matches(file)));
  const unread: Report["unread"] = [];
  const load = async (commit?: string, tooLarge?: (file: string) => void): Promise<Map<string, string>> => {
    const texts = new Map<string, string>();
    const list = commit === headCommit ? entries : await listFiles(root, commit);
    await readFiles(root, list.filter(({ file }) => wanted(file)), (file, text) => texts.set(file, text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")), tooLarge);
    return texts;
  };

  const texts = await load(headCommit, (file) => unread.push({ file, problem: "larger than 1 MB" }));
  let known: Finding[] = [];
  let moved = new Map<string, string>();
  if (baseCommit) {
    const old = await load(baseCommit);
    // Nothing that matters changed, so nothing can be new.
    if (old.size === texts.size && [...old].every(([file, text]) => texts.get(file) === text)) return { ...empty(baseCommit, headCommit), unread };
    moved = new Map((await movedFiles(root, baseCommit, headCommit)).map((one) => [one.new, one.old]));
    known = inspect(old, config, plugins).findings;
  }
  const { findings, unread: broken, ...outcome } = inspect(texts, config, plugins);
  const fresh = baseCommit ? withoutKnown(findings, known, moved) : findings;
  return { ...empty(baseCommit, headCommit), ...outcome, findings: fresh, known: findings.length - fresh.length, unread: [...unread, ...broken] };
}

const empty = (base: string | undefined, head: string | undefined): Report => ({
  base: base ?? "", head: head ?? "working folder", findings: [], compared: 0, unclear: [], possible: [], unmatched: [], allowed: 0, known: 0, notes: [], unread: [],
});

/** What a change adds. A problem that was there before, with the same or more lengths that fail, is not new. */
function withoutKnown(findings: Finding[], known: Finding[], moved: Map<string, string>): Finding[] {
  const left = [...known];
  return findings.filter((one) => {
    const same = left.findIndex(
      (old) =>
        old.kind === one.kind && old.field === one.field && old.layers.length === one.layers.length &&
        old.layers.every(({ layer, file }, i) => layer === one.layers[i]!.layer && (file === one.layers[i]!.file || file === moved.get(one.layers[i]!.file))) &&
        old.from <= one.from && (old.to ?? Infinity) >= (one.to ?? Infinity),
    );
    if (same < 0) return true;
    left.splice(same, 1);
    return false;
  });
}

/** Read one version of a repo, and compare its limits. */
export function inspect(texts: ReadonlyMap<string, string>, config: Config, plugins: LimitSource[] = []): Outcome & { unread: Report["unread"] } {
  const project = new Project(texts);
  const values = new Values(project);
  const facts: Facts = { models: readModels(texts), schemas: [], flows: [], links: [], inputs: [], byHand: new Set(), zod: zodVersions(texts) };
  const unread: Report["unread"] = [];
  const routes = new Routes(project, values);

  // Saved data goes first, so that only the files it passes through are searched for checks by hand.
  if (facts.models.size) {
    for (const [file, text] of texts) {
      const code = CODE.test(file) && WRITES.test(text) ? project.code(file) : undefined;
      if (code) facts.flows.push(...flowsIn(code, values, facts.models));
    }
  }
  if (facts.flows.some(({ text, column }) => typeof column.max === "number" && (text.max === "none" || (typeof text.max === "number" && text.max > column.max)))) {
    for (const file of new Set([...values.followed, ...facts.flows.flatMap(({ text, write }) => [write.file, text.place?.file ?? ""])])) {
      const code = project.code(file);
      if (code) for (const key of checkedByHand(code, values)) facts.byHand.add(key);
    }
  }
  for (const [file, text] of texts) {
    if (HTML.test(file)) facts.inputs.push(...inputsInHtml(file, text));
    for (const plugin of plugins) if (plugin.matches(file)) readWith(plugin, file, text, facts, unread);
    const [shows, checks] = [FORM.test(file) && HAS_INPUT.test(text), CODE.test(file) && HAS_SCHEMA.test(text)];
    const code = shows || checks ? project.code(file) : undefined;
    if (!code) continue;
    if (checks) facts.schemas.push(...schemasIn(code, values));
    if (shows) {
      const { inputs, links } = linksIn(code, values, routes);
      facts.inputs.push(...inputs);
      facts.links.push(...links);
    }
  }
  return { ...compare(facts, config), unread: [...unread, ...[...project.unread].map(([file, problem]) => ({ file, problem }))] };
}

const BUILDS = /^(object|strictObject|looseObject|extend|safeExtend|merge|pick|omit|union|discriminatedUnion|intersection)$/;

/** `z.object({ ... }).strict()` and the like. Working out every other call would take long. */
function buildsSchema(node: unknown): node is Node {
  for (let at = isNode(node) ? bare(node) : undefined; isCall(at); ) {
    const callee: Node = bare(at.callee);
    if (BUILDS.test((isMember(callee) ? propertyOf(callee) : nameOf(callee)) ?? "")) return true;
    at = isMember(callee) ? bare(callee.object) : undefined;
  }
  return false;
}

/** The schemas that have a name in a file. */
function schemasIn(code: Code, values: Values): Named[] {
  const found: Named[] = [];
  for (const node of walk(code.program)) {
    if (node.type !== "VariableDeclarator" || (node.id as Node).type !== "Identifier" || !buildsSchema(node.init)) continue;
    for (const one of values.of(node.init, code)) {
      if (one.is !== "schema") continue;
      const fields = new Map<string, TextSchema[]>();
      collect(one.schema, "", fields, 0);
      if (fields.size) found.push({ name: (node.id as Node).name as string, file: code.path, fields });
    }
  }
  return found;
}

function collect(schema: Schema, path: string, fields: Map<string, TextSchema[]>, depth: number): void {
  if (depth > 6) return;
  if (schema.type === "object") for (const [name, one] of schema.fields) collect(one, path ? `${path}.${name}` : name, fields, depth + 1);
  else if (schema.type === "list") collect(schema.item, path, fields, depth + 1);
  else if (schema.type === "union") for (const one of schema.options) collect(one, path, fields, depth + 1);
  if (path && schema.type === "text") fields.set(path, [...(fields.get(path) ?? []), ...textsIn(schema)]);
}

function readWith(plugin: LimitSource, file: string, text: string, facts: Facts, unread: Report["unread"]): void {
  let found: ReturnType<LimitSource["read"]>;
  try {
    found = plugin.read({ path: file, text });
  } catch (error) {
    unread.push({ file, problem: (error as Error).message.split("\n")[0]! });
    return;
  }
  for (const { model, field, max, line } of found) {
    if (plugin.layer === "form") facts.inputs.push({ file, line, name: field, max, ...(model && { form: model }) });
    else if (model === undefined) continue;
    else if (plugin.layer === "api") {
      const named = facts.schemas.find((one) => one.file === file && one.name === model) ?? { name: model, file, fields: new Map<string, TextSchema[]>() };
      if (!named.fields.size) facts.schemas.push(named);
      named.fields.set(field, [{ type: "text", max, field, place: { file, line } }]);
    } else {
      const known = facts.models.get(model) ?? { name: model, file, line, columns: new Map(), relations: new Map() };
      facts.models.set(model, known);
      known.columns.set(field, { model, name: field, file, line, max, type: max === "none" ? "no limit" : max === "unclear" ? "limit unclear" : `max ${max}`, id: false });
    }
  }
}

/** The version of Zod in the closest package.json that has it. */
function zodVersions(texts: ReadonlyMap<string, string>): Facts["zod"] {
  const versions = new Map<string, number | undefined>();
  const at = (folder: string): number | undefined => {
    if (!versions.has(folder)) {
      let version: number | undefined;
      try {
        const manifest = JSON.parse(texts.get(path.join(folder, "package.json")) ?? "{}") as Record<string, Record<string, string> | undefined>;
        version = Number(/\d+/.exec(manifest.dependencies?.zod ?? manifest.devDependencies?.zod ?? manifest.peerDependencies?.zod ?? "")?.[0]) || undefined;
      } catch {
        // Then the version is not known.
      }
      versions.set(folder, version ?? (folder === "." ? undefined : at(path.dirname(folder))));
    }
    return versions.get(folder);
  };
  return (file) => at(path.dirname(file));
}
