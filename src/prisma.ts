import type { Max, Place } from "./zod.js";

export interface Column extends Place {
  model: string;
  name: string;
  /** Its name in the database, when that is another one. */
  mapped?: string;
  max: Max;
  /** How the limit is shown: `VarChar(100)`, or `String (191 by default in MySQL)`. */
  type: string;
  why?: string;
  /** The database, such as "mysql". */
  provider?: string;
  /** An id has to match an existing row, or is made by the server. A longer one fails for that reason. */
  id: boolean;
}

export interface Model extends Place {
  name: string;
  columns: Map<string, Column>;
  /** Fields that lead to another model. */
  relations: Map<string, string>;
}

/** What Prisma makes from a `String` without a type. Checked with `prisma migrate diff`. The others have no limit. */
const DEFAULTS: Record<string, { max: number; name: string }> = { mysql: { max: 191, name: "MySQL" }, mariadb: { max: 191, name: "MariaDB" }, sqlserver: { max: 1000, name: "SQL Server" } };
const KNOWN = new Set(["mysql", "mariadb", "sqlserver", "postgresql", "postgres", "sqlite", "cockroachdb", "mongodb"]);

/** The limit of `@db.VarChar(100)` and the other types for texts. */
function limitOf(type: string, size: string | undefined, provider: string | undefined): Max {
  if (/^(N?VarChar|N?Char|String)$/i.test(type)) {
    if (size !== undefined) return /^\d+$/.test(size) ? Number(size) : "none";
    // PostgreSQL has no limit for `varchar`, but 1 for `char`. Others differ.
    return provider?.startsWith("postgres") || provider === "cockroachdb" ? (/Char$/.test(type) && !/Var/.test(type) ? 1 : "none") : "unclear";
  }
  // 255 bytes, so never more than 255 characters.
  if (type === "TinyText") return 255;
  return /^(Medium|Long|N)?Text$|^Citext$/i.test(type) ? "none" : "unclear";
}

/** All models of a repo. A project can have more than one database. */
export function readModels(texts: ReadonlyMap<string, string>): Map<string, Model> {
  const files = [...texts].filter(([path]) => path.endsWith(".prisma")).map(([path, text]) => ({ path, text }));
  // A schema can be split into several files. The one with `datasource` says where it starts.
  const roots = files.filter(({ text }) => /^\s*(datasource|capabilities)\s/m.test(text)).map(({ path }) => path);
  const groups = roots.length < 2 ? [files] : [...Map.groupBy(files, ({ path }) => (roots.includes(path) ? path : closest(path, roots))).values()];
  const databases = groups.filter((group) => group.length).map((group) => readPrisma(group, providerFor(group[0]!.path, texts)));
  const all = new Map<string, Model>();
  for (const models of databases) {
    // An app that supports two databases has the same models twice. Then a text has to fit in both.
    const same = [...models.keys()].filter((name) => all.has(name)).length > models.size / 2;
    for (const [name, model] of models) {
      const known = all.get(name);
      if (!known) {
        all.set(name, model);
        continue;
      }
      for (const [field, column] of model.columns) {
        const other = known.columns.get(field);
        if (!other) known.columns.set(field, column);
        else if (other.max === column.max) continue;
        else if (same) known.columns.set(field, typeof other.max !== "number" || (typeof column.max === "number" && column.max < other.max) ? column : other);
        else known.columns.set(field, { ...other, max: "unclear", why: "two databases have different limits for it" });
      }
      for (const [field, target] of model.relations) known.relations.set(field, target);
    }
  }
  return all;
}

/** The path that shares the longest start. */
function closest(path: string, others: string[]): string {
  const shared = (other: string): number => {
    let i = 0;
    while (i < path.length && path[i] === other[i]) i++;
    return i;
  };
  return others.reduce((best, other) => (shared(other) > shared(best) ? other : best));
}

/** From Prisma 8, the database is in prisma.config.ts: `import ... from "@prisma/orm-mysql/config"`. */
function providerFor(schema: string, texts: ReadonlyMap<string, string>): string | undefined {
  const configs = [...texts.keys()].filter((path) => /(^|\/)prisma\.config\.[cm]?[jt]s$|(^|\/)\.config\/prisma\.[cm]?[jt]s$/.test(path));
  const text = configs.length ? texts.get(closest(schema, configs)) : undefined;
  const name = /@prisma\/orm-(postgres|mysql|mariadb|sqlite|mongo)\/config/.exec(text ?? "")?.[1];
  return name && (name === "mongo" ? "mongodb" : name);
}

/** Read the models of one or more schema files that belong together. */
export function readPrisma(files: { path: string; text: string }[], known?: string): Map<string, Model> {
  const clean = files.map(({ path, text }) => ({ path, lines: text.split("\n").map((line) => line.replace(/("(?:[^"\\]|\\.)*")|\/\/.*$/g, "$1").trim()) }));
  const provider = clean.map(({ lines }) => /datasource\s+\w+\s*\{[^}]*?\bprovider\s*=\s*"(\w+)"/.exec(lines.join("\n"))?.[1]).find(Boolean) ?? known;
  /** `types { ShortName = String(storage: varchar, length: 35) }` */
  const named = new Map(clean.flatMap(({ lines }) => lines.flatMap((line) => { const [, name, type] = /^(\w+)\s*=\s*(.+)$/.exec(line) ?? []; return name && type ? [[name, type] as const] : []; })));
  const models = new Map<string, Model>();
  const blocks: { model: Model; file: string; fields: { line: number; name: string; type: string; mark: string; rest: string }[] }[] = [];
  for (const { path: file, lines } of clean) {
    let block: (typeof blocks)[number] | undefined;
    for (const [i, line] of lines.entries()) {
      const start = /^(model|type|view)\s+(\w+)\s*\{/.exec(line);
      if (start) blocks.push((block = { file, fields: [], model: { name: start[2]!, file, line: i + 1, columns: new Map(), relations: new Map() } }));
      else if (line === "}") block = undefined;
      else if (block) {
        const [, name, type, size, mark, rest] = /^(\w+)\s+([\w.]+)(\([^)]*\))?(\[\]|\?)?(.*)$/.exec(line) ?? [];
        if (name && type) block.fields.push({ line: i + 1, name, type: named.get(type) ?? type + (size ?? ""), mark: mark ?? "", rest: rest ?? "" });
      }
    }
    for (const { model } of blocks) models.set(model.name, model);
  }
  for (const { model, file, fields } of blocks) {
    const keys = new Set(fields.flatMap(({ rest }) => /@relation\([^)]*\bfields:\s*\[([^\]]*)\]/.exec(rest)?.[1]?.split(",").map((one) => one.trim()) ?? []));
    for (const { line, name, type, mark, rest } of fields) {
      if (models.has(type)) model.relations.set(name, type);
      const modern = /^(?:String\(.*\blength:\s*(\d+)|sql\.(?:Var)?[cC]har\(\s*(\d+))/.exec(type);
      if ((type !== "String" && !modern) || mark === "[]") continue;
      const [, native, size] = modern ? [, "varchar", modern[1] ?? modern[2]] : (/@\w+\.(\w+)(?:\(\s*(\w+)\s*\))?/.exec(rest) ?? []);
      const standard = DEFAULTS[provider ?? ""];
      const max: Max = native ? limitOf(native, size, provider) : standard ? standard.max : KNOWN.has(provider ?? "") ? "none" : "unclear";
      const mapped = /@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(rest)?.[1];
      model.columns.set(name, {
        model: model.name, name, file, line, max,
        type: native ? `${native}${size === undefined ? "" : `(${size})`}` : standard ? `String (${standard.max} by default in ${standard.name})` : "String",
        ...(mapped && { mapped }),
        ...(provider && { provider }),
        ...(max === "unclear" && { why: native ? `the size of ${native} is not known` : "the database is not known" }),
        id: keys.has(name) || /@id\b/.test(rest) || /@(default|onCreate)\((cuid|uuid|ulid|nanoid|dbgenerated|auto)\(/.test(rest),
      });
    }
  }
  return models;
}
