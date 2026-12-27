import path from "node:path/posix";
import { parseExpression } from "@babel/parser";
import { bare, isCall, isMember, isNode, nameOf, propertyOf, read, walk, type Node } from "./read.js";
import { lookUp, scopesOf, type Binding, type Scope, type Scopes } from "./scopes.js";

/** What an exported name is: a name in the same file, a piece of code, or something from another file. */
export interface Export {
  binding?: Binding;
  node?: Node;
  from?: { path: string; name: string };
}

/** One code file, read as a tree. */
export class Code {
  readonly program: Node;
  readonly #scopes: Scopes;
  #calls?: Map<string, Node[]>;
  #exports?: { names: Map<string, Export>; all: string[] };

  constructor(
    readonly path: string,
    text: string,
  ) {
    this.program = read(path, text);
    this.#scopes = scopesOf(this.program);
  }

  get top(): Scope {
    return this.#scopes.top;
  }

  parent(node: Node): Node | undefined {
    return this.#scopes.parents.get(node);
  }

  /** The names that are valid at a piece of code. */
  scope(node: Node): Scope {
    for (let at: Node | undefined = node; at; at = this.parent(at)) {
      const scope = this.#scopes.of.get(at);
      if (scope) return scope;
    }
    return this.top;
  }

  /** What the file exports, and the files from which it passes on everything. */
  get exports(): { names: ReadonlyMap<string, Export>; all: string[] } {
    if (this.#exports) return this.#exports;
    const [names, all]: [Map<string, Export>, string[]] = [new Map(), []];
    const own = (name: string): Export => {
      const binding = this.top.names.get(name) ?? this.top.types.get(name);
      return binding?.from ? { from: binding.from } : binding ? { binding } : {};
    };
    for (const node of this.program.body as Node[]) {
      const source = isNode(node.source) ? (node.source.value as string) : undefined;
      if (node.type === "ExportAllDeclaration" && source !== undefined) all.push(source);
      if (node.type === "ExportDefaultDeclaration") names.set("default", { node: node.declaration as Node });
      if (node.type !== "ExportNamedDeclaration") continue;
      for (const one of (node.specifiers as Node[] | undefined) ?? []) {
        const [name, local] = [nameOf(one.exported)!, nameOf(one.local)!];
        names.set(name, source === undefined ? own(local) : { from: { path: source, name: one.type === "ExportNamespaceSpecifier" ? "*" : local } });
      }
      const declared = node.declaration as Node | undefined;
      const list = declared?.type === "VariableDeclaration" ? (declared.declarations as Node[]).flatMap(({ id }) => [...walk(id as Node)]) : declared ? [declared.id as Node] : [];
      for (const one of list) if (one?.type === "Identifier") names.set(one.name as string, own(one.name as string));
    }
    return (this.#exports = { names, all });
  }

  /** All calls of something with this name, such as `save(a)` and `users.save(a)`. */
  calls(name: string): Node[] {
    if (!this.#calls) {
      this.#calls = new Map();
      for (const node of walk(this.program)) {
        if (!isCall(node)) continue;
        const callee = bare(node.callee as Node);
        const called = isMember(callee) ? propertyOf(callee) : nameOf(callee);
        if (called === undefined) continue;
        const known = this.#calls.get(called);
        if (known) known.push(node);
        else this.#calls.set(called, [node]);
      }
    }
    return this.#calls.get(name) ?? [];
  }

  find(name: string, node: Node, kind: "names" | "types" = "names"): ReturnType<typeof lookUp> {
    return lookUp(name, this.scope(node), kind);
  }
}

export const CODE = /\.[cm]?[jt]sx?$/;
const ENDINGS = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs"];

/** All files of one version of a repo. Code is only read when it is needed. */
export class Project {
  readonly texts: ReadonlyMap<string, string>;
  /** Files that could not be read, with the reason. */
  readonly unread = new Map<string, string>();
  readonly #codes = new Map<string, Code | undefined>();
  readonly #aliases = new Map<string, Alias[]>();
  readonly #resolved = new Map<string, string | undefined>();
  #packages?: Map<string, string>;
  #calls?: Map<string, string[]>;

  constructor(texts: ReadonlyMap<string, string>) {
    this.texts = texts;
  }

  code(file: string): Code | undefined {
    if (!this.#codes.has(file)) {
      const text = CODE.test(file) ? this.texts.get(file) : undefined;
      let code: Code | undefined;
      try {
        code = text === undefined ? undefined : new Code(file, text);
      } catch (error) {
        this.unread.set(file, (error as Error).message.split("\n")[0]!);
      }
      this.#codes.set(file, code);
    }
    return this.#codes.get(file);
  }

  /** Files in which something with this name is called. */
  callers(name: string): string[] {
    if (!this.#calls) {
      this.#calls = new Map();
      for (const [file, text] of this.texts) {
        if (!CODE.test(file)) continue;
        for (const called of new Set([...text.matchAll(/([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\(/g)].map((match) => match[1]!))) {
          const files = this.#calls.get(called);
          if (files) files.push(file);
          else this.#calls.set(called, [file]);
        }
      }
    }
    return this.#calls.get(name) ?? [];
  }

  /** The file that an import stands for, when it is in the repo. */
  resolve(from: string, wanted: string): string | undefined {
    const key = `${path.dirname(from)}\0${wanted}`;
    if (!this.#resolved.has(key)) this.#resolved.set(key, this.#find(from, wanted));
    return this.#resolved.get(key);
  }

  #find(from: string, wanted: string): string | undefined {
    if (/^\.\.?(\/|$)/.test(wanted)) return this.#existing(path.join(path.dirname(from), wanted));
    for (const { start, end, targets } of this.#aliasesFor(path.dirname(from))) {
      if (!wanted.startsWith(start) || !wanted.endsWith(end) || wanted.length < start.length + end.length) continue;
      const middle = wanted.slice(start.length, wanted.length - end.length);
      for (const target of targets) {
        const file = this.#existing(target.replace("*", () => middle));
        if (file) return file;
      }
    }
    return this.#inPackage(wanted);
  }

  #existing(base: string): string | undefined {
    const clean = path.normalize(base).replace(/\/$/, "");
    // TypeScript code imports `./a.ts` as `./a.js`.
    const typed = /\.[cm]?jsx?$/.test(clean) ? [clean.replace(/js(x?)$/, "ts$1"), clean.replace(/js$/, "tsx")] : [];
    return [...ENDINGS.map((ending) => clean + ending), ...typed].find((name) => CODE.test(name) && this.texts.has(name));
  }

  /** `paths` and `baseUrl` of the closest tsconfig.json that has them. */
  #aliasesFor(folder: string): Alias[] {
    const known = this.#aliases.get(folder);
    if (known) return known;
    // Tools such as Vite keep them in tsconfig.app.json.
    const names = ["tsconfig.json", "jsconfig.json", "tsconfig.app.json", "tsconfig.base.json"].map((name) => path.join(folder, name));
    const own = names.flatMap((name) => this.#aliasesIn(name));
    const parent = path.dirname(folder);
    const found = own.length || parent === folder ? own : this.#aliasesFor(parent);
    this.#aliases.set(folder, found);
    return found;
  }

  #aliasesIn(file: string, depth = 0): Alias[] {
    const config = this.#json(file) as { extends?: string | string[]; compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } } | undefined;
    if (!config || depth > 5) return [];
    const { baseUrl, paths } = config.compilerOptions ?? {};
    const base = path.join(path.dirname(file), baseUrl ?? ".");
    const own = Object.entries(paths ?? {}).flatMap(([pattern, targets]) => {
      const [start = "", end = ""] = pattern.split("*");
      return Array.isArray(targets) ? [{ start, end, targets: targets.map((target) => path.join(base, String(target))) }] : [];
    });
    if (baseUrl !== undefined) own.push({ start: "", end: "", targets: [path.join(base, "*")] });
    if (own.length) return own.sort((a, b) => b.start.length - a.start.length);
    return [config.extends ?? []].flat().flatMap((name) => {
      const target = path.join(path.dirname(file), String(name));
      return String(name).startsWith(".") ? this.#aliasesIn(this.texts.has(target) ? target : `${target}.json`, depth + 1) : [];
    });
  }

  /** Settings files may have comments, so they are read as code. */
  #json(file: string): unknown {
    const text = this.texts.get(file);
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      try {
        return plain(parseExpression(text) as unknown as Node);
      } catch {
        return undefined;
      }
    }
  }

  /** A package of the same repo, such as `@app/schemas` or `@app/schemas/user`. */
  #inPackage(wanted: string): string | undefined {
    if (!this.#packages) {
      this.#packages = new Map();
      for (const file of this.texts.keys()) {
        if (path.basename(file) !== "package.json") continue;
        const { name } = (this.#json(file) ?? {}) as { name?: string };
        if (name) this.#packages.set(name, path.dirname(file));
      }
    }
    const [, name = "", rest = ""] = /^((?:@[^/]+\/)?[^/]+)\/?(.*)$/.exec(wanted) ?? [];
    const folder = this.#packages.get(name);
    if (folder === undefined) return undefined;
    const manifest = (this.#json(path.join(folder, "package.json")) ?? {}) as { exports?: unknown; main?: string; types?: string; module?: string };
    const given = [...targets(manifest.exports, rest ? `./${rest}` : "."), ...(rest ? [] : [manifest.types, manifest.main, manifest.module])];
    // The repo has the source and not what is built from it.
    const places = given.filter((one): one is string => typeof one === "string").flatMap((one) => [one, one.replace(/^(\.\/)?(dist|build|lib)\//, "src/").replace(/\.d\.([cm]?ts)$/, ".$1"), one.replace(/^(\.\/)?(dist|build|lib)\//, "").replace(/\.d\.([cm]?ts)$/, ".$1")]);
    for (const place of [...places, rest || "index", `src/${rest || "index"}`]) {
      const file = this.#existing(path.join(folder, place)) ?? this.#existing(path.join(folder, place.replace(/\.[cm]?[jt]sx?$/, "")));
      if (file) return file;
    }
    return undefined;
  }
}

interface Alias {
  start: string;
  end: string;
  targets: string[];
}

/** Where `exports` in a package.json leads for one name. */
function targets(exports: unknown, name: string): string[] {
  if (typeof exports === "string") return name === "." ? [exports] : [];
  if (typeof exports !== "object" || exports === null) return [];
  const all = (value: unknown): string[] => (typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(all) : []);
  const entries = Object.entries(exports);
  if (!entries.some(([key]) => key.startsWith("."))) return name === "." ? all(exports) : [];
  for (const [key, value] of entries) {
    if (key === name) return all(value);
    const [start = "", end] = key.split("*");
    if (end !== undefined && name.startsWith(start) && name.endsWith(end)) return all(value).map((target) => target.replace("*", () => name.slice(start.length, name.length - end.length)));
  }
  return [];
}

/** The value of code that is only data, as in a settings file. */
function plain(node: Node): unknown {
  if (node.type === "ObjectExpression") return Object.fromEntries((node.properties as Node[]).map((one) => [nameOf(one.key), isNode(one.value) ? plain(one.value) : undefined]));
  if (node.type === "ArrayExpression") return (node.elements as Node[]).map(plain);
  return node.value;
}
