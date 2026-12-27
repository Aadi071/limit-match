import type { Config } from "./config.js";
import type { Input, Link } from "./forms.js";
import { plain, subjectOf } from "./names.js";
import type { Column, Model } from "./prisma.js";
import type { Finding, Layer, LayerName, Skipped } from "./types.js";
import type { Flow } from "./writes.js";
import { keyOf, type Max, type Place, type TextSchema } from "./zod.js";

/** A schema with the name it has in the code. */
export interface Named {
  /** `createTicketSchema` */
  name: string;
  file: string;
  fields: Map<string, TextSchema[]>;
}

/** What was read from the code of a project. */
export interface Facts {
  models: Map<string, Model>;
  schemas: Named[];
  flows: Flow[];
  links: Link[];
  inputs: Input[];
  /** Fields that the code checks by itself. */
  byHand: Set<string>;
  /** The version of Zod that a file uses. */
  zod(file: string): number | undefined;
}

export interface Outcome {
  findings: Finding[];
  compared: number;
  unclear: Skipped[];
  possible: Skipped[];
  unmatched: Skipped[];
  allowed: number;
  notes: string[];
}

const ID = /(^|[a-z0-9_])(id|Id|ID|Uuid|UUID)s?$/;
const number = (max: Max): max is number => typeof max === "number";
const count = (value: number): string => value.toLocaleString("en-US");

export const shown = (max: Max): string => (max === "none" ? "no limit" : max === "unclear" ? "limit unclear" : `max ${max}`);

/** "101 to 255", or "more than 100". */
export const range = (from: number, to: number | null): string => (to === null ? `more than ${count(from - 1)}` : from === to ? count(from) : `${count(from)} to ${count(to)}`);

/** Compare the limits of each field, from the outside to the inside. */
export function compare(facts: Facts, config: Config): Outcome {
  const findings = new Map<string, Finding>();
  const compared = new Set<string>();
  const [unclear, possible]: [Map<string, Skipped>, Map<string, Skipped>] = [new Map(), new Map()];
  const notes: string[] = [];
  const pairs = pairsOf(facts, config, possible, notes);
  const matched = new Set(pairs.map(({ text }) => keyOf(text)));

  const layer = (name: LayerName, { file, line }: Place, max: Max, text = shown(max)): Layer => ({ layer: name, file, line, max, text });
  const skip = (list: Map<string, Skipped>, field: string, { file, line }: Place, reason: string): void => void list.set(`${field}\0${file}\0${line}`, { field, file, line, reason });
  const add = (finding: Finding): void => {
    const key = `${finding.field}\0${finding.layers.map(({ file, line }) => `${file}:${line}`).join("\0")}`;
    const known = findings.get(key);
    // One place can have several limits, as in `short.or(long)`. The widest one lets a text through.
    if (!known || (finding.to ?? Infinity) > (known.to ?? Infinity)) findings.set(key, finding);
  };
  const linksOf = Map.groupBy(facts.links, ({ text }) => keyOf(text));

  for (const { text, column, write, match } of pairs) {
    const field = `${column.model}.${column.name}`;
    const place = text.place!;
    if (column.max === "none") {
      compared.add(keyOf(text));
      continue;
    }
    const reason = column.max === "unclear" ? (column.why ?? "the size of the column is not known") : text.max === "unclear" ? (text.why ?? "the limit is not in the code") : facts.byHand.has(keyOf(text)) ? "the code checks it by itself" : undefined;
    // An id is made by the server or has to match a row. A longer one would fail for that reason.
    if (text.max === "none" && (column.id || ID.test(column.name) || ID.test(text.field ?? ""))) {
      compared.add(keyOf(text));
      continue;
    }
    if (number(text.max) && number(column.max) && text.max <= column.max) {
      compared.add(keyOf(text));
      const equal = text.max === column.max && config.strictUnits && facts.zod(place.file) !== 3 && column.provider === "sqlserver" && /^NVar|^NChar|^String/.test(column.type);
      if (equal) {
        add({ kind: "note", field, match, saved: write, from: text.max, to: text.max, layers: [layer("api", place, text.max), layer("database", column, column.max, column.type)],
          message: "Zod 4 counts 😀 as 1 and SQL Server as 2, so a text with emoji can still be too long for the column" });
      }
      continue;
    }
    if (reason) {
      skip(unclear, field, place, reason);
      continue;
    }
    compared.add(keyOf(text));
    const [from, to] = [(column.max as number) + 1, number(text.max) ? text.max : null];
    const forms = (linksOf.get(keyOf(text)) ?? []).map(({ input }) => input);
    // The widest input counts. One without a limit lets everything through.
    const widest = forms.find(({ max }) => max === "none") ?? forms.filter(({ max }) => number(max)).sort((a, b) => (b.max as number) - (a.max as number))[0];
    const stops = widest && number(widest.max) && widest.max <= (column.max as number);
    add({
      kind: "problem", field, match, saved: write, from, to,
      layers: [...(widest ? [layer("form", widest, widest.max)] : []), layer("api", place, text.max), layer("database", column, column.max, column.type)],
      message: `Text of ${range(from, to)} characters passes the API and fails in the database${stops ? ". The form stops earlier, so this needs a request without the form" : ""}`,
    });
  }

  // From the form to the API.
  const names = new Map(facts.schemas.flatMap(({ name, fields }) => [...fields].flatMap(([field, texts]) => texts.map((text) => [keyOf(text), `${name}.${field}`] as const))));
  const columns = new Map(pairs.map(({ text, column }) => [keyOf(text), `${column.model}.${column.name}`]));
  for (const { input, text } of facts.links) {
    const field = columns.get(keyOf(text)) ?? names.get(keyOf(text)) ?? text.field ?? "?";
    if (text.max === "unclear" || input.max === "unclear") {
      skip(unclear, field, input.max === "unclear" ? input : text.place!, (input.max === "unclear" ? input.why : text.why) ?? "the limit is not in the code");
      continue;
    }
    compared.add(keyOf(text));
    if (text.max === "none" || (number(input.max) && input.max < text.max)) continue;
    const layers = [layer("form", input, input.max), layer("api", text.place!, text.max)];
    if (input.max === text.max) {
      if (config.strictUnits && facts.zod(text.place!.file) !== 3) {
        add({ kind: "note", field, layers, match: "code", saved: null, from: text.max, to: text.max, message: "The browser counts 😀 as 2 and Zod 4 as 1, so the form stops earlier when a text has emoji" });
      }
      continue;
    }
    const [from, to] = [text.max + 1, number(input.max) ? input.max : null];
    add({
      kind: to === null ? "note" : "problem", field, layers, match: "code", saved: null, from, to,
      message: to === null ? `Nothing stops the user at ${count(text.max)} characters while typing. The API refuses a longer text later` : `Text of ${range(from, to)} characters can be typed in the form, and the API refuses it`,
    });
  }
  formsByName(facts, pairs, add, compared, layer);

  const allowed = new Set(config.allow.map(({ field }) => field.split(".").map(plain).join(".")));
  const used = new Set<string>();
  const all = [...findings.values()].filter(({ field }) => {
    const key = field.split(".").map(plain).join(".");
    if (!allowed.has(key)) return true;
    used.add(key);
    return false;
  });
  for (const { field } of config.allow) if (!used.has(field.split(".").map(plain).join("."))) notes.push(`"${field}" in "allow" is not needed any more.`);
  const rank = ({ kind }: Finding): number => (kind === "problem" ? 0 : 1);
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return {
    findings: all.sort((a, b) => rank(a) - rank(b) || order(a.field, b.field) || order(a.layers[0]!.file, b.layers[0]!.file) || a.layers[0]!.line - b.layers[0]!.line),
    compared: compared.size,
    unclear: [...unclear.values()],
    possible: [...possible.values()],
    unmatched: unmatchedOf(facts, new Set([...matched, ...compared, ...facts.links.map(({ text }) => keyOf(text))])),
    allowed: findings.size - all.length,
    notes,
  };
}

interface Pair {
  text: TextSchema;
  column: Column;
  write: Place | null;
  match: Finding["match"];
}

/** Which field of a schema belongs to which column. */
function pairsOf(facts: Facts, config: Config, possible: Map<string, Skipped>, notes: string[]): Pair[] {
  const pairs: Pair[] = [];
  const settled = new Set<string>();
  const byName = new Map([...facts.models.values()].map((model) => [plain(model.name), model]));
  const columns = new Map<string, Column[]>();
  for (const model of facts.models.values()) {
    for (const column of model.columns.values()) for (const name of new Set([column.name, column.mapped ?? column.name].map(plain))) columns.set(name, [...(columns.get(name) ?? []), column]);
  }
  const named = (field: string): Column[] => columns.get(plain(field)) ?? [];
  const columnOf = (model: Model | undefined, field: string): Column | undefined => (model ? named(field).find((column) => column.model === model.name) : undefined);

  // 1. The config file. It always wins.
  for (const [from, to] of Object.entries(config.match)) {
    const [name = "", ...path] = from.split(".");
    const [model = "", ...rest] = to.split(".");
    const texts = facts.schemas.filter((schema) => schema.name === name).flatMap(({ fields }) => fields.get(path.join(".")) ?? []);
    const column = columnOf(byName.get(plain(model)), rest.join("."));
    if (!texts.length || !column) {
      notes.push(`"${from}": "${to}" in "match" is not used, because ${texts.length ? `there is no column ${to}` : `there is no text field ${from}`}.`);
      continue;
    }
    for (const text of texts) {
      settled.add(keyOf(text));
      pairs.push({ text, column, write: null, match: "config" });
    }
  }

  // 2. What the code does with the text. A field that is saved in two columns has to fit in both.
  const saved = new Set<string>();
  for (const { text, column, write } of facts.flows) {
    if (!text.place) continue;
    saved.add(keyOf(text));
    if (!settled.has(keyOf(text))) pairs.push({ text, column, write, match: "code" });
  }

  // 3. The names of the schema and the field. When both agree, it is the same field.
  for (const { name, fields } of facts.schemas) {
    const subject = subjectOf(name);
    const model = subject === undefined ? undefined : byName.get(subject);
    for (const [path, texts] of fields) {
      for (const text of texts) {
        if (saved.has(keyOf(text)) || settled.has(keyOf(text)) || !text.place) continue;
        const column = path.includes(".") ? undefined : columnOf(model, path);
        // Without a limit it could be a schema for something else, such as an answer from another service.
        if (column && number(text.max)) pairs.push({ text, column, write: null, match: "name" });
        else {
          const others = column ? [column] : named(path);
          const wrong = others.filter(({ max, id }) => number(max) && !id && !ID.test(path) && (text.max === "none" || (number(text.max) && text.max > max)));
          if (wrong.length === 1) possible.set(keyOf(text), { field: `${name}.${path}`, ...text.place, reason: `${shown(text.max)}, and ${wrong[0]!.model}.${wrong[0]!.name} is ${wrong[0]!.type}` });
        }
      }
    }
  }
  return pairs;
}

/** `<input name="title">` in a `TicketForm`, when following the code did not lead to a schema. */
function formsByName({ inputs, links, schemas, models }: Facts, pairs: Pair[], add: (finding: Finding) => void, compared: Set<string>, layer: (name: LayerName, place: Place, max: Max, text?: string) => Layer): void {
  const linked = new Set(links.map(({ input }) => input));
  const byName = new Map([...models.values()].map((model) => [plain(model.name), model]));
  for (const input of inputs) {
    const subject = input.form === undefined ? undefined : subjectOf(input.form);
    const model = subject === undefined ? undefined : byName.get(subject);
    if (linked.has(input) || !model || input.name === undefined || !number(input.max)) continue;
    const column = [...model.columns.values()].find(({ name, mapped }) => plain(name) === plain(input.name!) || plain(mapped ?? "") === plain(input.name!));
    if (!column) continue;
    // What the API does with this column, when it is known.
    const texts = [...pairs.filter((pair) => pair.column === column).map(({ text }) => text), ...schemas.filter(({ name }) => subjectOf(name) === subject).flatMap(({ fields }) => fields.get(input.name!) ?? [])];
    const strictest = texts.filter(({ max, place }) => number(max) && place).sort((a, b) => (a.max as number) - (b.max as number))[0];
    compared.add(`${input.file}:${input.line}`);
    const field = `${column.model}.${column.name}`;
    // With several schemas for one column, it is not clear which one this form uses.
    const same = new Set(texts.map(({ max }) => max)).size === 1;
    if (strictest && same && input.max > (strictest.max as number)) {
      add({ kind: "problem", field, match: "name", saved: null, from: (strictest.max as number) + 1, to: input.max, layers: [layer("form", input, input.max), layer("api", strictest.place!, strictest.max)],
        message: `Text of ${range((strictest.max as number) + 1, input.max)} characters can be typed in the form, and the API refuses it` });
    } else if (!texts.length && number(column.max) && input.max > column.max) {
      add({ kind: "problem", field, match: "name", saved: null, from: column.max + 1, to: input.max, layers: [layer("form", input, input.max), layer("database", column, column.max, column.type)],
        message: `Text of ${range(column.max + 1, input.max)} characters can be typed in the form and fails in the database` });
    }
  }
}

function unmatchedOf({ schemas }: Facts, matched: Set<string>): Skipped[] {
  const found = new Map<string, Skipped>();
  for (const { name, fields } of schemas) {
    for (const [path, texts] of fields) for (const text of texts) if (text.place && !matched.has(keyOf(text)) && !found.has(keyOf(text))) found.set(keyOf(text), { field: `${name}.${path}`, ...text.place, reason: "not seen being saved" });
  }
  return [...found.values()];
}
