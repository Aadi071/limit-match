import { describe, expect, test } from "vitest";
import { parseConfig, skipper } from "../dist/config.js";
import { subjectOf } from "../dist/names.js";
import { markdown, text } from "../dist/report.js";
import { inspect } from "../dist/run.js";
import type { Finding, Report } from "../dist/types.js";
import { brief, prisma, route, type Files } from "./fixture.js";

const inspected = (files: Files) => inspect(new Map(Object.entries(files) as [string, string][]), parseConfig(undefined));
const found = (files: Files): string[] => inspected(files).findings.map(brief);
const NOTE = prisma({ Note: ["title String @db.VarChar(10)", "text String @db.VarChar(10)"] });
/** What is found when a schema with this field is saved in a column for 10 characters. */
const title = (field: string, before = ""): string => {
  const { findings, unclear, compared } = inspected({ "schema.prisma": NOTE, "a.ts": route(`title: ${field}`, "note", before) });
  return findings[0] ? `${findings[0].from} to ${findings[0].to ?? "any"}` : unclear.length ? "unclear" : compared ? "fine" : "not compared";
};

describe("Zod", () => {
  test.for([
    ["z.string().max(20)", "11 to 20"],
    ["z.string().max(10)", "fine"],
    ["z.string().max(20).optional().default('')", "11 to 20"],
    ["z.string().max(20).transform((text) => text.trim())", "11 to 20"],
    ["z.string().transform((text) => text.slice(0, 10))", "fine"],
    ["z.preprocess((x) => x, z.string().max(20))", "11 to 20"],
    ["z.string().max(20).or(z.string().max(30))", "11 to 30"],
    ["z.string().or(z.literal(''))", "11 to any"],
    ["z.coerce.string().max(20)", "11 to 20"],
    ["z.email()", "11 to any"],
    ["z.string().email().max(20)", "11 to 20"],
    ["z.string().uuid()", "11 to 36"],
    ["z.string().refine(isTitle)", "unclear"],
    ["z.string().max(getLimit())", "unclear"],
    ["z.string().max(20).refine(isTitle)", "unclear"],
    ["z.string().regex(/^[a-z]{1,9}$/)", "unclear"],
    ["z.string().regex(/^[a-z]+$/)", "11 to any"],
  ])("%s: %s", ([field, expected]) => {
    expect(title(field!)).toBe(expected);
  });

  test("texts from a fixed list, numbers and dates are not texts with a length", () => {
    for (const field of ['z.enum(["a", "b"])', 'z.literal("a")', "z.number().max(500)", "z.coerce.date()", "z.boolean()"]) expect(title(field), field).toMatch(/^(not compared|fine)$/);
  });

  test("schemas that are made from others keep their limits", () => {
    const save = (schema: string) => found({ "schema.prisma": NOTE, "a.ts": `import { z } from "zod";\nconst base = z.object({ title: z.string().max(20), text: z.string().max(30) });\nconst schema = ${schema};\nexport const save = (input: unknown) => db.note.create({ data: schema.parse(input) });\n` });
    const [both, onlyTitle] = [["problem Note.text api 30, database 10: 11 to 30", "problem Note.title api 20, database 10: 11 to 20"], ["problem Note.title api 20, database 10: 11 to 20"]];
    expect(save("base.partial()")).toEqual(both);
    expect(save("base.omit({ text: true })")).toEqual(onlyTitle);
    expect(save("base.pick({ title: true })")).toEqual(onlyTitle);
    expect(save("base.extend({ text: z.string().max(5) })")).toEqual(onlyTitle);
    expect(save("z.object({ ...base.shape, text: z.string().max(5) })")).toEqual(onlyTitle);
    expect(save("base.merge(z.object({ text: z.number() }))")).toEqual(onlyTitle);
  });
});

describe("Prisma", () => {
  const column = (type: string, provider = "postgresql", more = "") => found({ "schema.prisma": prisma({ Note: [`title ${type}`] }, provider) + more, "a.ts": route("title: z.string().max(5000)", "note") })[0]?.split(": ")[1];

  test.for([
    ["String @db.VarChar(70)", "postgresql", "71 to 5000"],
    ["String? @unique @db.Char(4)", "postgresql", "5 to 5000"],
    ["String @db.NVarChar(80)", "sqlserver", "81 to 5000"],
    ["String @db.NVarChar(Max)", "sqlserver", undefined],
    ["String @db.TinyText", "mysql", "256 to 5000"],
    ["String @db.MediumText", "mysql", undefined],
    ["String", "mysql", "192 to 5000"],
    ["String", "mariadb", "192 to 5000"],
    ["String", "cockroachdb", undefined],
    ["String // @db.VarChar(5)", "postgresql", undefined],
  ] as const)("%s in %s", ([type, provider, expected]) => {
    expect(column(type, provider)).toBe(expected);
  });

  test("a schema in several files has one provider", () => {
    const files = { "prisma/schema/main.prisma": 'datasource db {\n  provider = "mysql"\n}\n', "prisma/schema/note.prisma": "model Note {\n  id Int @id\n  title String\n}\n" };
    expect(found({ ...files, "a.ts": route("title: z.string().max(200)", "note") })).toEqual(["problem Note.title api 200, database 191: 192 to 200"]);
  });

  test("Prisma 8: the contract file and the new client", () => {
    const files = {
      "prisma/contract.prisma": "// use prisma-8\n\nmodel Note {\n  id    Int @id\n  title String\n  text  String(storage: varchar, length: 20)\n}\n",
      "prisma.config.ts": 'import { defineConfig } from "@prisma/orm-mysql/config";\nexport default defineConfig({});\n',
      "a.ts": 'import { z } from "zod";\nconst schema = z.object({ title: z.string().max(200), text: z.string().max(30) });\nexport async function save(input: unknown) {\n  const { title, text } = schema.parse(input);\n  await db.orm.Note.create({ title });\n  await db.orm.Note.where({ id: 1 }).updateFirst({ text });\n}\n',
    };
    expect(found(files)).toEqual(["problem Note.text api 30, database 20: 21 to 30", "problem Note.title api 200, database 191: 192 to 200"]);
  });
});

describe("following the data", () => {
  const save = (code: string, files: Files = {}) => found({ "schema.prisma": NOTE, "a.ts": `import { z } from "zod";\nconst schema = z.object({ name: z.string().max(20) });\n${code}`, ...files });
  const PROBLEM = ["problem Note.title api 20, database 10: 11 to 20"];

  test.for([
    ["another name", "export const a = (x: unknown) => { const { name: label } = schema.parse(x); return db.note.create({ data: { title: label } }); };"],
    ["safeParse", "export const a = (x: unknown) => { const result = schema.safeParse(x); if (!result.success) return; return db.note.create({ data: { title: result.data.name } }); };"],
    ["update and upsert", "export const a = (x: unknown) => { const d = schema.parse(x); return db.note.upsert({ where: { id: 1 }, create: { title: d.name }, update: {} }); };"],
    ["a function of the same file", "const store = (title: string) => db.note.update({ where: { id: 1 }, data: { title } });\nexport const a = (x: unknown) => store(schema.parse(x).name);"],
    ["tRPC", "export const a = t.procedure.input(schema).mutation(({ input, ctx }) => ctx.db.note.create({ data: { title: input.name } }));"],
    ["a list", "export const a = (x: unknown) => { const list = z.array(schema).parse(x); return db.note.createMany({ data: list.map((one) => ({ title: one.name })) }); };"],
    ["conditional fields", "export const a = (x: unknown) => { const { name } = schema.parse(x); return db.note.update({ where: { id: 1 }, data: { ...(name && { title: name.trim() }) } }); };"],
    ["a nested write", "export const a = (x: unknown) => { const d = schema.parse(x); return db.book.create({ data: { notes: { create: [{ title: d.name }] } } }); };"],
  ])("%s", ([, code]) => {
    const files: Files = code!.includes("db.book") ? { "schema.prisma": prisma({ Note: ["title String @db.VarChar(10)", "book Book @relation(fields: [id], references: [id])"], Book: ["notes Note[]"] }) } : {};
    expect(save(`${code}\n`, files)).toEqual(PROBLEM);
  });

  test("a text that is cut before it is saved fits", () => {
    expect(save("export const a = (x: unknown) => db.note.create({ data: { title: schema.parse(x).name.slice(0, 10) } });\n")).toEqual([]);
  });

  test("two functions that call each other come to an end", () => {
    expect(save("const a = (x: string): string => (x ? b(x) : x);\nconst b = (x: string): string => a(x);\nexport const c = (x: unknown) => db.note.create({ data: { title: a(schema.parse(x).name) } });\n").length).toBeLessThan(2);
  });
});

describe("silent when it is not certain", () => {
  const save = (body: string) => inspected({ "schema.prisma": NOTE, "a.ts": `import { z } from "zod";\nconst schema = z.object({ title: z.string() });\nexport async function save(input: unknown) {\n  const { title } = schema.parse(input);\n${body}\n}\n` });
  const WRITE = "await db.note.create({ data: { title } });";

  test.for([
    ["a check by a function", `if (!isTitle(title)) return;\n${WRITE}`],
    ["a length that is compared", `if (title.length > 10) throw new Error();\n${WRITE}`],
    ["a list of allowed texts", `if (!TITLES.includes(title)) return;\n${WRITE}`],
    ["a row that has to exist", `const known = await db.title.findFirst({ where: { title } });\nif (!known) throw new Error();\n${WRITE}`],
  ])("%s", ([, body]) => {
    expect(save(body!)).toMatchObject({ findings: [], unclear: [{ field: "Note.title" }] });
  });

  test("a check for something else changes nothing", () => {
    for (const body of [`if (!title) return;\n${WRITE}`, `if (title.length === 0) return;\n${WRITE}`, `const twin = await db.note.findFirst({ where: { title } });\nif (twin) throw new Error();\n${WRITE}`]) expect(save(body).findings, body).toHaveLength(1);
  });

  test("what comes back from the database was checked when it was saved", () => {
    expect(save("const row = await db.job.findFirst({ where: { id: 1 } });\nconst stored = schema.parse(row.payload);\nawait db.note.create({ data: { title: stored.title } });").findings).toEqual([]);
  });

  test("ids are made by the server or have to match a row", () => {
    const files = { "schema.prisma": prisma({ Note: ["authorId String @db.VarChar(25)"] }), "a.ts": route("authorId: z.string()", "note") };
    expect(found(files)).toEqual([]);
    expect(found({ ...files, "a.ts": route("authorId: z.string().max(40)", "note") })).toHaveLength(1);
    const key = { "schema.prisma": 'datasource db {\n  provider = "mysql"\n}\nmodel Country {\n  code String @id\n  title String\n}\n', "a.ts": route("code: z.string(), title: z.string()", "country") };
    expect(found(key)).toEqual(["problem Country.title api none, database 191: 192 to any"]);
  });

  test("a schema and a model with other words in their names are not the same", () => {
    expect(found({ "schema.prisma": NOTE, "a.ts": 'import { z } from "zod";\nexport const noteFilterSchema = z.object({ title: z.string().max(20) });\n' })).toEqual([]);
  });
});

describe("one state behind several inputs", () => {
  const dialog = (inputs: string, send: string) => {
    const files = {
      "app/page.tsx": `import { useState } from "react";\nexport function Dialog({ kind }: { kind: string }) {\n  const [form, setForm] = useState({ text: "" });\n  const post = (body: object) => fetch("/api/notes", { method: "POST", body: JSON.stringify(body) });\n  const send = () => { ${send} };\n  return <div>${inputs}</div>;\n}\n`,
      "app/api/notes/route.ts": 'import { z } from "zod";\nconst schema = z.discriminatedUnion("action", [z.object({ action: z.literal("a"), title: z.string().max(10) }), z.object({ action: z.literal("b"), text: z.string().max(50) })]);\nexport async function POST(request: Request) {\n  const body = schema.parse(await request.json());\n}\n',
    };
    return found(files).map((one) => one.replace(/^\w+ \S*?(\w+) /, "$1 "));
  };
  const input = (max: number) => `<input maxLength={${max}} value={form.text} onChange={(e) => setForm({ text: e.target.value })} />`;
  const SEND = 'post(kind === "a" ? { action: "a", title: form.text } : { action: "b", text: form.text });';

  test("only the input that is shown counts", () => {
    expect(dialog(`{kind === "a" ? ${input(10)} : ${input(50)}}`, SEND)).toEqual([]);
    expect(dialog(`{kind === "a" && ${input(10)}}{kind === "b" && ${input(50)}}`, SEND)).toEqual([]);
    expect(dialog(`{kind === "a" && ${input(10)}}{kind !== "a" && ${input(50)}}`, 'if (kind === "a") post({ action: "a", title: form.text }); else post({ action: "b", text: form.text });')).toEqual([]);
  });

  test("a real difference is still found", () => {
    expect(dialog(`{kind === "a" ? ${input(20)} : ${input(50)}}`, SEND)).toEqual(["title form 20, api 10: 11 to 20"]);
    expect(dialog(`{kind === "a" ? ${input(10)} : ${input(60)}}`, SEND)).toEqual(["text form 60, api 50: 51 to 60"]);
  });

  test("without a condition that says otherwise, every input counts", () => {
    expect(dialog(`${input(10)}${input(50)}`, SEND)).toEqual(["title form 50, api 10: 11 to 50"]);
    expect(dialog(`{big ? ${input(10)} : ${input(50)}}`, SEND)).toEqual(["title form 50, api 10: 11 to 50"]);
  });

  test("a field of an earlier step counts, although it is not shown any more", () => {
    expect(dialog(`{kind === "first" && ${input(20)}}`, SEND)).toEqual(["title form 20, api 10: 11 to 20"]);
    expect(dialog(`{kind === "first" && ${input(20)}}{kind === "second" && ${input(10)}}`, SEND)).toEqual(["title form 20, api 10: 11 to 20"]);
  });
});

test("what a schema or a form is about", () => {
  const names = { createStaffSchema: "staff", StaffForm: "staff", EditTicketDialog: "ticket", update_order_item_input: "orderitem", formSchema: undefined, schema: undefined, noteFilterSchema: "notefilter" };
  for (const [name, subject] of Object.entries(names)) expect(subjectOf(name), name).toBe(subject);
});

test("tests, generated files and code of others are skipped", () => {
  const skip = skipper(parseConfig('{ "skip": ["old/**"] }'));
  for (const file of ["a.test.ts", "src/__tests__/a.ts", "node_modules/a/b.ts", "src/generated/zod.ts", "a.d.ts", "old/a.ts", "app/x.stories.tsx"]) expect(skip(file), file).toBe(true);
  for (const file of ["src/a.ts", "src/contest/a.ts", "prisma/schema.prisma"]) expect(skip(file), file).toBe(false);
});

describe("the report", () => {
  const finding = (field: string, kind: Finding["kind"] = "problem"): Finding => ({
    kind, field, from: 11, to: 20, message: "Text of 11 to 20 characters fails", match: "code", saved: null,
    layers: [{ layer: "api", file: "a.ts", line: 1, max: 20, text: "max 20" }, { layer: "database", file: "b.prisma", line: 2, max: 10, text: "VarChar(10)" }],
  });
  const report = (findings: Finding[], more: Partial<Report> = {}): Report => ({ base: "", head: "working folder", findings, compared: 3, unclear: [], possible: [], unmatched: [], allowed: 0, known: 0, notes: [], unread: [], ...more });

  test("names from the repo cannot add markup or hidden characters", () => {
    const one = finding("A.b");
    one.layers[0]!.file = "x`@me <img>\u202E.ts";
    expect(markdown(report([one]))).toContain("- API: `` x`@me <img>\\u{202e}.ts:1 `` `max 20`");
    expect(text(report([one]))).toContain("\\u{202e}");
  });

  test("a comment stays below the limit of GitHub", () => {
    const many = Array.from({ length: 900 }, (_, i) => finding(`Model.field${i}`));
    expect(markdown(report(many)).length).toBeLessThan(60_000);
    expect(markdown(report(many))).toContain("900 problems.");
    expect(markdown(report(many.slice(0, 12)))).toContain("<summary>2 more problems</summary>");
  });

  test("only the first notes are shown, and the rest are counted", () => {
    const shown = text(report(Array.from({ length: 7 }, (_, i) => finding(`A.b${i}`, "note"))));
    expect(shown).toContain("No problems, 7 notes");
    expect(shown).toContain("... and 2 more notes (see --verbose)");
  });

  test("it says what was not compared", () => {
    const skipped = { field: "A.b", file: "a.ts", line: 1, reason: "x" };
    expect(text(report([], { unclear: [skipped], unmatched: [skipped, skipped], allowed: 1 }))).toBe("No problems\n\nCompared 3 fields. Not compared: 1 field has an unclear limit, 2 fields were not seen being saved (see --verbose). 1 finding allowed in the config file.");
  });
});
