import type { Code } from "./code/project.js";
import { bare, isCall, isMember, isNode, propertyOf, walk, type Node } from "./code/read.js";
import type { Value, Values } from "./code/values.js";
import { textsIn } from "./guards.js";
import type { Column, Model } from "./prisma.js";
import type { Place, TextSchema } from "./zod.js";

/** A checked text that the code saves in a column. */
export interface Flow {
  text: TextSchema;
  column: Column;
  /** Where it is saved. */
  write: Place;
}

/** Files without one of these cannot save anything. */
export const WRITES = /\.(create|update|upsert)(Many|All|First)?(AndReturn|AndCount)?\s*\(/;
const WRITE = /^(create|update|upsert)(Many|All|First)?(AndReturn|AndCount)?$/;
const lowerFirst = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);

/** The names in `prisma.orm.public.User.where(...).updateFirst`, from the start to the end. */
function chain(node: Node): string[] {
  const names: string[] = [];
  for (let at = bare(node); ; ) {
    if (isCall(at)) at = bare(at.callee as Node);
    else if (isMember(at)) {
      names.unshift(propertyOf(at) ?? "");
      at = bare(at.object as Node);
    } else return names;
  }
}

/** Follow everything that a file saves with Prisma back to the schemas that checked it. */
export function flowsIn(file: Code, values: Values, models: Map<string, Model>): Flow[] {
  const byName = new Map([...models.values()].map((model) => [lowerFirst(model.name), model]));
  const found: Flow[] = [];
  for (const node of walk(file.program)) {
    const [argument] = isCall(node) ? (node.arguments as Node[]) : [];
    if (!argument || !isMember(node.callee) || !WRITE.test(propertyOf(node.callee) ?? "")) continue;
    const write = { file: file.path, line: node.loc.start.line };
    const owner = bare(node.callee.object as Node);
    // Up to Prisma 7: `prisma.user.create({ data: { ... } })`
    const model = isMember(owner) ? byName.get(propertyOf(owner) ?? "") : undefined;
    const names = chain(owner);
    const orm = names.indexOf("orm");
    if (orm >= 0) {
      // From Prisma 8: `db.orm.public.User.create({ ... })`, and without `public` in MySQL.
      const target = models.get(names[orm + 1] ?? "") ?? models.get(names[orm + 2] ?? "");
      const given = target ? values.of(argument, file) : [];
      if (!target) continue;
      if (propertyOf(node.callee) === "upsert") for (const name of ["create", "update"]) saved(values.member(given, name), target, write, 0);
      else saved(given, target, write, 0);
    } else if (model) {
      const given = values.of(argument, file);
      for (const name of ["data", "create", "update"]) saved(values.member(given, name), model, write, 0);
    }
  }

  /** `data` can be one row or a list of rows. */
  function saved(data: Value[], model: Model, write: Place, depth: number): void {
    const rows = data.flatMap((one): Value[] => (one.is === "list" ? one.items.flat() : one.is === "data" && one.schema.type === "list" ? [{ is: "data", schema: one.schema.item }] : [one])).filter((one) => one.is === "object" || one.is === "data");
    if (!rows.length || depth > 4) return;
    for (const column of model.columns.values()) {
      const own = values.member(rows, column.name);
      for (const one of [...own, ...values.member(own.filter((value) => value.is === "object"), "set")]) {
        if (one.is !== "data") continue;
        for (const text of textsIn(one.schema)) found.push({ text, column, write });
      }
    }
    for (const [name, target] of model.relations) {
      const other = models.get(target)!;
      const all = values.member(rows, name);
      // Prisma 8: `posts: (p) => p.create([{ ... }])`
      for (const one of all) {
        if (one.is !== "function") continue;
        for (const call of walk(one.node)) if (isCall(call) && isMember(call.callee) && WRITE.test(propertyOf(call.callee) ?? "") && isNode((call.arguments as Node[])[0])) saved(values.of((call.arguments as Node[])[0]!, one.file), other, write, depth + 1);
      }
      const nested = all.filter((one) => one.is === "object");
      if (!nested.length) continue;
      saved(values.member(nested, "create"), other, write, depth + 1);
      saved(values.member(values.member(nested, "createMany"), "data"), other, write, depth + 1);
      const update = values.member(nested, "update");
      saved([...update, ...values.member(update.filter((one) => one.is === "object"), "data")], other, write, depth + 1);
      for (const kind of ["upsert", "connectOrCreate"]) for (const part of ["create", "update"]) saved(values.member(values.member(nested, kind).filter((one) => one.is === "object"), part), other, write, depth + 1);
    }
  }
  return found;
}
