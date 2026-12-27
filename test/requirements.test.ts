import { Ajv } from "ajv";
import path from "node:path";
import { expect, test } from "vitest";
import { brief, cli, compareFiles, find, prisma, readText, repo, route, run, temporaryFolder } from "./fixture.js";

const STAFF = prisma({ Staff: ["displayName String @db.VarChar(100)"] });
const MYSQL = prisma({ Staff: ["displayName String"] }, "mysql");

test("the example of the README: 255 in the API and 100 in the database", async () => {
  const dir = repo({ "prisma/schema.prisma": STAFF, "src/staff.ts": route("displayName: z.string().max(255)") });
  const { code, stdout } = await cli([], dir);
  expect(code).toBe(1);
  expect(stdout).toBe(`1 problem

  Staff.displayName
    API       src/staff.ts:3          max 255
    Database  prisma/schema.prisma:7  VarChar(100)
    Text of 101 to 255 characters passes the API and fails in the database
    Saved in src/staff.ts:6

Compared 1 field.
`);
});

test.for([
  ["a number", "z.string().max(255)", "", "255: 101 to 255"],
  ["an exact length", "z.string().length(120)", "", "120: 101 to 120"],
  ["a constant", "z.string().trim().max(LONG)", "const LONG = 200;\n", "200: 101 to 200"],
  ["a constant in an object", "z.string().max(LIMITS.staff.name)", "const LIMITS = { staff: { name: 10 * 15 } } as const;\n", "150: 101 to 150"],
  ["the smallest of two limits", "z.string().max(500).max(300)", "", "300: 101 to 300"],
  ["a helper", "text(180)", "const text = (max: number) => z.string().trim().min(1).max(max);\n", "180: 101 to 180"],
  ["no limit", "z.string().min(1)", "", "none: 101 to any"],
  ["optional and nullable", "z.string().max(255).nullish()", "", "255: 101 to 255"],
])("F1: %s in Zod", async ([, field, before, expected]) => {
  expect(await find({ "schema.prisma": STAFF, "a.ts": route(`displayName: ${field}`, "staff", before) })).toEqual([`problem Staff.displayName api ${expected!.split(":")[0]}, database 100:${expected!.split(":")[1]}`]);
});

test("F1: constants, schemas and helpers from other files are followed", async () => {
  const files = {
    "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
    "schema.prisma": STAFF,
    "src/limits.ts": "export const NAME_MAX = 255;\n",
    "src/index.ts": 'export * from "./limits";\n',
    "src/schemas.ts": 'import { z } from "zod";\nimport { NAME_MAX } from "@/index";\nexport const input = z.object({ displayName: z.string().max(NAME_MAX) });\nexport type Input = z.infer<typeof input>;\n',
    "src/save.ts": 'import type { Input } from "@/schemas";\nexport const save = ({ displayName }: Input) => db.staff.update({ where: { id: 1 }, data: { displayName } });\n',
  };
  expect(await find(files)).toEqual(["problem Staff.displayName api 255, database 100: 101 to 255"]);
});

test.for([
  ["mysql", "192 to 500"],
  ["sqlserver", undefined],
  ["postgresql", undefined],
  ["sqlite", undefined],
])("F2: a column without a type in %s", async ([provider, range]) => {
  const found = await find({ "schema.prisma": prisma({ Staff: ["displayName String"] }, provider), "a.ts": route("displayName: z.string().max(500)") });
  expect(found).toEqual(range ? [`problem Staff.displayName api 500, database 191: ${range}`] : []);
});

test("F2: SQL Server has 1000 by default, and @db.Text has no limit that matters", async () => {
  const files = (type: string, provider: string) => ({ "schema.prisma": prisma({ Staff: [`displayName String ${type}`] }, provider), "a.ts": route("displayName: z.string().max(5000)") });
  expect(await find(files("", "sqlserver"))).toEqual(["problem Staff.displayName api 5000, database 1000: 1001 to 5000"]);
  expect(await find(files("@db.Text", "mysql"))).toEqual([]);
});

const FORM = (attribute: string, before = ""): string =>
  `import { useForm } from "react-hook-form";\nimport { zodResolver } from "@hookform/resolvers/zod";\nimport { schema } from "./schema";\n${before}export function StaffForm() {\n  const { register } = useForm({ resolver: zodResolver(schema) });\n  return <input {...register("displayName")} ${attribute} />;\n}\n`;
const SCHEMA = 'import { z } from "zod";\nexport const schema = z.object({ displayName: z.string().max(50) });\n';

test.for([
  ['maxLength="80"', ""],
  ["maxLength={80}", ""],
  ["maxLength={MAX}", "const MAX = 80;\n"],
])("F3: %s in a form is 80", async ([attribute, before]) => {
  expect(await find({ "form.tsx": FORM(attribute!, before), "schema.ts": SCHEMA })).toEqual(["problem displayName form 80, api 50: 51 to 80".replace("displayName", "schema.displayName")]);
});

test("F3: a form without a limit is a note, and a stricter form is fine", async () => {
  expect(await find({ "form.tsx": FORM(""), "schema.ts": SCHEMA })).toEqual(["note schema.displayName form none, api 50: 51 to any"]);
  expect(await find({ "form.tsx": FORM("maxLength={50}"), "schema.ts": SCHEMA })).toEqual([]);
  expect((await cli([], repo({ "form.tsx": FORM(""), "schema.ts": SCHEMA }))).code).toBe(0);
});

test("F3: inputs in HTML", async () => {
  const page = '<form id="staff-form">\n  <input name="display_name" maxlength="150">\n  <input type="checkbox" name="x">\n</form>\n';
  expect(await find({ "index.html": page, "schema.prisma": STAFF })).toEqual(["problem Staff.displayName form 150, database 100: 101 to 150"]);
});

test("F3: what a user types is followed through useState and fetch to the route", async () => {
  const form = `import { useState } from "react";
export default function Page() {
  const [title, setTitle] = useState("");
  const [draft, setDraft] = useState({ body: "" });
  const save = () => fetch(\`/api/teams/\${id}/notes\`, { method: "POST", body: JSON.stringify({ title: title.trim(), text: draft.body }) });
  return <><input value={title} maxLength={300} /><textarea value={draft.body} maxLength={90} /></>;
}
`;
  const files = { "app/page.tsx": form, "app/api/teams/[id]/notes/route.ts": route("title: z.string().max(200), text: z.string().max(80)", "note"), "schema.prisma": prisma({ Note: ["title String @db.VarChar(200)", "text String"] }) };
  expect(await find(files)).toEqual(["problem Note.text form 90, api 80: 81 to 90", "problem Note.title form 300, api 200: 201 to 300"]);
});

test("F4: createStaffSchema.displayName and Staff.display_name are the same field", async () => {
  const files = { "schema.prisma": prisma({ Staff: ["display_name String @db.VarChar(100)"] }), "a.ts": 'import { z } from "zod";\nexport const createStaffSchema = z.object({ displayName: z.string().max(255) });\n' };
  const report = await run(repo(files));
  expect(report.findings).toMatchObject([{ kind: "problem", field: "Staff.display_name", from: 101, to: 255, match: "name", saved: null }]);
  expect((await cli([], repo(files))).stdout).toContain("fails in the database (matched by name)");
});

test("F5: each finding has its places, and the exact lengths that fail", async () => {
  const report = await run(repo({ "schema.prisma": MYSQL, "a.ts": route("displayName: z.string().max(192)") }));
  expect(report.findings).toMatchObject([{ from: 192, to: 192, saved: { file: "a.ts", line: 6 }, layers: [{ layer: "api", file: "a.ts", line: 3 }, { layer: "database", file: "schema.prisma", line: 7, text: "String (191 by default in MySQL)" }] }]);
  expect(report.findings[0]!.message).toBe("Text of 192 characters passes the API and fails in the database");
});

test("F6: a name that fits several models is not reported", async () => {
  const models = prisma({ User: ["name String @db.VarChar(20)"], Product: ["name String @db.VarChar(50)"] });
  const files = { "schema.prisma": models, "a.ts": 'import { z } from "zod";\nexport const formSchema = z.object({ name: z.string().max(255) });\n' };
  const report = await run(repo(files));
  expect(report).toMatchObject({ findings: [], compared: 0, possible: [], unmatched: [{ field: "formSchema.name" }] });
});

test("F6: a possible match is only shown with --verbose", async () => {
  const files = { "schema.prisma": prisma({ User: ["nickname String @db.VarChar(20)"] }), "a.ts": 'import { z } from "zod";\nexport const formSchema = z.object({ nickname: z.string().max(255) });\n' };
  const dir = repo(files);
  const [quiet, verbose] = await Promise.all([cli([], dir), cli(["--verbose"], dir)]);
  expect(quiet).toMatchObject({ code: 0 });
  expect(quiet.stdout).toContain("1 possible match");
  expect(quiet.stdout).not.toContain("User.nickname");
  expect(verbose.stdout).toContain("formSchema.nickname  a.ts:2  max 255, and User.nickname is VarChar(20)");
});

test.for([
  ["an environment variable", "z.string().max(Number(process.env.MAX))", ""],
  ["a check of its own", "z.string().refine((text) => text.length < 80)", ""],
  ["one of two schemas", "process.env.SHORT ? z.string().max(80) : z.string()", ""],
  ["a limit that is added later", "make(80)", "const make = (max?: number) => { let one = z.string(); if (max) one = one.max(max); return one; };\n"],
])("F7: %s is unclear, and counted", async ([, field, before]) => {
  const report = await run(repo({ "schema.prisma": STAFF, "a.ts": route(`displayName: ${field}`, "staff", before) }));
  expect(report).toMatchObject({ findings: [], compared: 0, unclear: [{ field: "Staff.displayName", file: "a.ts" }] });
});

test("F8: the config file matches fields, and allows a difference with a reason", async () => {
  const files = {
    "schema.prisma": prisma({ User: ["name String @db.VarChar(50)"], Log: ["message String @db.VarChar(10)"] }),
    "a.ts": 'import { z } from "zod";\nexport const signupSchema = z.object({ fullName: z.string().max(80) });\n',
    "b.ts": route("message: z.string()", "log"),
    "limit-match.config.json": JSON.stringify({ match: { "signupSchema.fullName": "User.name" }, allow: [{ field: "log.message", reason: "Cut before saving" }] }),
  };
  const report = await run(repo(files));
  expect(report).toMatchObject({ allowed: 1, notes: [], findings: [{ field: "User.name", match: "config", from: 51, to: 80 }] });
});

test.for([
  [{ allow: [{ field: "Log.message" }] }, '"Log.message" in "allow" needs a "reason"'],
  [{ allow: [{ field: "Log.message", reason: " " }] }, 'needs a "reason"'],
  [{ match: { signup: "User.name" } }, '"match" must be an object such as'],
  [{ mach: {} }, 'unknown setting "mach"'],
] as const)("F8: %j is refused with exit code 2", async ([config, message]) => {
  const { code, stderr } = await cli([], repo({ "limit-match.config.json": JSON.stringify(config) }));
  expect(code).toBe(2);
  expect(stderr).toContain(message);
  expect(stderr).not.toContain("    at ");
});

const limits = (max: number): string => `export const MAX = ${max};\n`;
const STAFF_WITH_NOTE = prisma({ Staff: ["displayName String @db.VarChar(100)", "note String @db.VarChar(10)"] });
const SAVES = route("displayName: z.string().max(MAX), note: z.string().max(20)", "staff", 'import { MAX } from "./limits";\n');

test.for([
  ["other files", { "readme.md": "x", "b.ts": "export const x = 1;\n" }, []],
  ["a larger constant in another file", { "limits.ts": limits(130) }, ["problem Staff.displayName api 130, database 100: 101 to 130"]],
  ["a smaller column", { "schema.prisma": STAFF_WITH_NOTE.replace("VarChar(100)", "VarChar(90)") }, ["problem Staff.displayName api 120, database 90: 91 to 120"]],
  ["a limit that is better, but not enough", { "limits.ts": limits(110) }, []],
  ["a file that moved", { "a.ts": null, "src/a.ts": SAVES.replace("./limits", "../limits") }, []],
] as const)("F9: with --base, only what is new or worse is reported: %s", async ([, change, expected]) => {
  const report = await compareFiles({ "schema.prisma": STAFF_WITH_NOTE, "limits.ts": limits(120), "a.ts": SAVES }, change);
  expect(report.findings.map(brief)).toEqual(expected);
  expect(report.known).toBe(2 - expected.length);
});

test("F10: a plugin adds the limits of another library", async () => {
  const files = { "schema.prisma": STAFF, "a.ts": 'import * as yup from "yup";\nexport const createStaffSchema = yup.object({\n  displayName: yup\n    .string()\n    .max(255),\n  age: yup.number().max(3),\n});\n' };
  const plugin = path.resolve(import.meta.dirname, "../examples/yup-plugin.mjs");
  const { code, stdout } = await cli(["--plugin", plugin], repo(files));
  expect(code).toBe(1);
  expect(stdout).toContain("a.ts:3           max 255");
  expect(stdout).toContain("101 to 255");
  const broken = path.join(temporaryFolder(), "x.mjs");
  expect((await cli(["--plugin", broken], repo(files))).stderr).toContain("Could not load the plugin");
});

test("S9: exit codes", async () => {
  expect((await cli([], repo({ "a.txt": "x" }))).code).toBe(0);
  expect((await cli([], temporaryFolder())).code).toBe(2);
  expect((await cli(["--base", "nope"], repo({ "a.txt": "x" }))).code).toBe(2);
  expect((await cli(["--what"], repo({ "a.txt": "x" }))).code).toBe(2);
});

test("strictUnits tells when equal limits count emoji in another way", async () => {
  const files = { "form.tsx": FORM("maxLength={50}"), "schema.ts": SCHEMA, "package.json": '{ "dependencies": { "zod": "^4.0.0" } }' };
  const strict = { "limit-match.config.json": '{ "strictUnits": true }' };
  expect(await find({ ...files, ...strict })).toEqual(["note schema.displayName form 50, api 50: 50 to 50"]);
  expect(await find({ ...files, ...strict, "package.json": '{ "dependencies": { "zod": "^3.25.0" } }' })).toEqual([]);
});

test("the JSON output follows its schema", async () => {
  const validate = new Ajv().compile(JSON.parse(readText(path.resolve(import.meta.dirname, "../schema/report.schema.json"))) as object);
  const { stdout } = await cli(["--format", "json"], repo({ "schema.prisma": STAFF, "a.ts": route("displayName: z.string(), other: z.string()"), "form.tsx": FORM(""), "schema.ts": SCHEMA, "broken.tsx": "z.object({ <input" }));
  const report = JSON.parse(stdout) as { findings: unknown[]; unread: unknown[] };
  expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  expect(report.findings).toHaveLength(2);
  expect(report.unread).toHaveLength(1);
});
