#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { currentPullRequest, publish } from "./github.js";
import { FORMATS, markdown, problems, text, type Format } from "./report.js";
import { check } from "./run.js";
import { SetupError, type LimitSource } from "./types.js";

const HELP = `Usage:
  limit-match [options]                 compare all text limits in the repo
  limit-match --base <ref> [options]    only report what a change adds

Finds texts that a form or a Zod schema accepts, and that a deeper layer refuses:
the form allows 255 characters, and the database column has 100.

Options:
  -b, --base <ref>     only report what is new since this branch, tag or commit.
                       Not needed for a pull request in GitHub Actions
      --head <ref>     check this instead of the working folder
  -d, --dir <folder>   a folder in the repo. Default: the current one
  -p, --plugin <file>  read limits from one more library. Can be given several times
  -f, --format <name>  text (default), json, or github (job summary and comment)
      --verbose        also list what was not compared, and why
  -h, --help           show this help
  -v, --version        show the version

Exit codes:
  0  no problems. There can be notes
  1  at least one problem
  2  the check could not finish

Files are only read, never changed or run.`;

async function load(file: string): Promise<LimitSource[]> {
  let given: unknown;
  try {
    given = ((await import(pathToFileURL(path.resolve(file)).href)) as { default?: unknown }).default;
  } catch (error) {
    throw new SetupError(`Could not load the plugin ${file}: ${(error as Error).message}`);
  }
  const plugins = [given].flat() as Partial<LimitSource>[];
  const right = plugins.every((one) => ["form", "api", "database"].includes(one?.layer as string) && typeof one.matches === "function" && typeof one.read === "function");
  if (!right) throw new SetupError(`${file} is not a plugin. Its default export needs "layer", "matches" and "read"`);
  return plugins as LimitSource[];
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      base: { type: "string", short: "b" },
      head: { type: "string" },
      dir: { type: "string", short: "d", default: process.cwd() },
      plugin: { type: "string", short: "p", multiple: true, default: [] },
      format: { type: "string", short: "f", default: "text" },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    const manifest = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    console.log((JSON.parse(manifest) as { version: string }).version);
    return 0;
  }
  const format = values.format as Format;
  if (!FORMATS.includes(format)) throw new SetupError(`Unknown format: ${format}`);
  const pullRequest = format === "github" ? currentPullRequest() : undefined;
  try {
    const report = await check({
      dir: values.dir,
      plugins: (await Promise.all(values.plugin.map(load))).flat(),
      ...(values.base !== undefined && { base: values.base }),
      ...(values.head !== undefined && { head: values.head }),
      ...(pullRequest && { pullRequest }),
    });
    const wrong = problems(report).length > 0;
    console.log(format === "json" ? JSON.stringify(report, null, 2) : text(report, values.verbose));
    if (format === "github") await publish(markdown(report), wrong, pullRequest);
    return wrong ? 1 : 0;
  } catch (error) {
    // An older comment would now be wrong, so it must say that this check failed.
    if (format === "github" && error instanceof SetupError) {
      await publish("### limit-match\n\nThe check could not finish, so nothing is known about the limits. The log of this job has the reason.", false, pullRequest);
    }
    throw error;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const expected = error instanceof SetupError || String((error as { code?: string }).code).startsWith("ERR_PARSE_ARGS");
    console.error(`limit-match: ${expected ? (error as Error).message : ((error as Error).stack ?? String(error))}`);
    process.exitCode = 2;
  },
);
