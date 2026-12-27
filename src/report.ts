import type { Finding, LayerName, Report, Skipped } from "./types.js";

export const FORMATS = ["text", "json", "github"] as const;
export type Format = (typeof FORMATS)[number];

const LAYERS: Record<LayerName, string> = { form: "Form", api: "API", database: "Database" };
/** Many forms have no limit at all. The first ones show the idea. */
const MOST_NOTES = 5;

const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
/** Make characters visible that cannot be seen, or that change how the text around them is shown. */
const visible = (text: string): string => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (char) => (char === "\t" ? " " : `\\u{${char.codePointAt(0)!.toString(16)}}`));

export const problems = ({ findings }: Report): Finding[] => findings.filter(({ kind }) => kind === "problem");
const notesOf = ({ findings }: Report): Finding[] => findings.filter(({ kind }) => kind === "note");
const matched = ({ match }: Finding): string => (match === "name" ? " (matched by name)" : match === "config" ? " (matched in the config file)" : "");

/** One line that says what was found. */
export function headline(report: Report): string {
  const [wrong, notes] = [problems(report).length, notesOf(report).length];
  const fresh = report.base ? "new " : "";
  return `${wrong ? count(wrong, `${fresh}problem`) : `No ${fresh}problems`}${notes ? `, ${count(notes, `${fresh}note`)}` : ""}`;
}

/** What was compared, and what was not. */
export function coverage(report: Report, hint = " (see --verbose)"): string {
  const { compared, unclear, possible, unmatched, allowed, known, unread } = report;
  const open = [unclear.length && `${count(unclear.length, "field")} ${unclear.length === 1 ? "has" : "have"} an unclear limit`, possible.length && `${count(possible.length, "possible match", "possible matches")}`, unmatched.length && `${count(unmatched.length, "field")} ${unmatched.length === 1 ? "was" : "were"} not seen being saved`].filter(Boolean);
  const more = [allowed && `${count(allowed, "finding")} allowed in the config file.`, known && `${count(known, "finding")} ${known === 1 ? "was" : "were"} there before this change.`, unread.length && `${count(unread.length, "file")} could not be read.`].filter(Boolean);
  if (report.base && !compared && !open.length) return "Nothing that sets a limit was changed.";
  return [`Compared ${count(compared, "field")}.`, ...(open.length ? [`Not compared: ${open.join(", ")}${hint}.`] : []), ...more].join(" ");
}

export function text(report: Report, verbose = false): string {
  const lines = [headline(report), ""];
  const notes = notesOf(report);
  const shown = [...problems(report), ...(verbose ? notes : notes.slice(0, MOST_NOTES))];
  for (const one of shown) {
    const width = Math.max(...one.layers.map(({ file, line }) => `${file}:${line}`.length));
    lines.push(`  ${visible(one.field)}${one.kind === "note" ? "  note" : ""}`);
    for (const { layer, file, line, text } of one.layers) lines.push(`    ${LAYERS[layer].padEnd(8)}  ${visible(`${file}:${line}`).padEnd(width)}  ${visible(text)}`);
    lines.push(`    ${one.message}${matched(one)}`);
    if (one.saved) lines.push(`    Saved in ${visible(one.saved.file)}:${one.saved.line}`);
    lines.push("");
  }
  if (notes.length && !verbose && notes.length > MOST_NOTES) lines.push(`  ... and ${count(notes.length - MOST_NOTES, "more note")} (see --verbose)`, "");
  if (verbose) {
    const list = (title: string, skipped: Skipped[]): void => {
      if (skipped.length) lines.push(`${title} (${skipped.length.toLocaleString("en-US")})`, ...skipped.map(({ field, file, line, reason }) => `  ${visible(field)}  ${visible(file)}:${line}  ${visible(reason)}`), "");
    };
    list("Unclear limits", report.unclear);
    list("Possible matches", report.possible);
    list("Not seen being saved", report.unmatched);
  }
  for (const note of report.notes) lines.push(`Note: ${visible(note)}`);
  for (const { file, problem } of report.unread) lines.push(`Not read: ${visible(file)}, ${visible(problem)}`);
  if (report.notes.length || report.unread.length) lines.push("");
  return [...lines, coverage(report, verbose ? "" : undefined)].join("\n");
}

/** Text from the repo goes into code marks, so it cannot add links, mentions or markup to a comment. */
function code(value: string): string {
  const flat = visible(value) || " ";
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  // Markdown takes one space away at each end, but only when both ends have one.
  const space = longest || /^ .* $/.test(flat) ? " " : "";
  return `${fence}${space}${flat}${space}${fence}`;
}

const fold = (summary: string, lines: string[]): string[] => ["<details>", `<summary>${summary}</summary>`, "", ...lines, "", "</details>", ""];
const item = (one: Finding): string[] => [
  `**${code(one.field)}**: ${one.message}${matched(one)}`,
  "",
  ...one.layers.map(({ layer, file, line, text }) => `- ${LAYERS[layer]}: ${code(`${file}:${line}`)} ${code(text)}`),
  ...(one.saved ? [`- Saved in ${code(`${one.saved.file}:${one.saved.line}`)}`] : []),
  "",
];

const SHOWN = 10;

/** A comment for the pull request. `limit` keeps it below the size that GitHub accepts. */
export function markdown(report: Report, limit = 60_000): string {
  const [wrong, notes] = [problems(report), notesOf(report)];
  const lines = ["### limit-match", "", `${headline(report)}.`, "", ...wrong.slice(0, SHOWN).flatMap(item)];
  if (wrong.length > SHOWN) lines.push(...fold(count(wrong.length - SHOWN, "more problem"), wrong.slice(SHOWN).flatMap(item)));
  if (notes.length) lines.push(...fold(count(notes.length, "note"), notes.flatMap(item)));
  if (report.notes.length) lines.push(...report.notes.map((note) => `- Note: ${code(note)}`), "");
  if (report.unread.length) lines.push(...fold(`${count(report.unread.length, "file")} could not be read`, report.unread.map(({ file, problem }) => `- ${code(file)}: ${code(problem)}`)));
  lines.push(`<sub>${coverage(report, "")}${report.base ? ` Compared with ${report.base.slice(0, 9)}.` : ""}</sub>`);
  const full = lines.join("\n");
  if (full.length <= limit) return full;
  // Cutting inside a fold would break the page, so give the short version.
  return [...lines.slice(0, 3), "", "The full list is too long for a comment. It is in the log of this job."].join("\n");
}
