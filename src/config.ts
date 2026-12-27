import picomatch from "picomatch";
import { SetupError } from "./types.js";

export const CONFIG_FILE = "limit-match.config.json";

export interface Config {
  /** Fields that belong together: `{ "signupSchema.fullName": "User.name" }`. This wins over what the code says. */
  match: Record<string, string>;
  /** Fields that may differ, each with a reason. */
  allow: { field: string; reason: string }[];
  /** Globs of files that are not read. */
  skip: string[];
  /** Also tell when two equal limits count emoji in another way. */
  strictUnits: boolean;
}

const FIELD = /^[\w$]+\.[\w$.]+$/;

export function parseConfig(text: string | undefined): Config {
  const config: Config = { match: {}, allow: [], skip: [], strictUnits: false };
  if (text === undefined) return config;
  let given: Record<string, unknown>;
  try {
    given = JSON.parse(text.replace(/^\uFEFF/, "")) as typeof given;
  } catch (error) {
    throw new SetupError(`${CONFIG_FILE} is not valid JSON: ${(error as Error).message}`);
  }
  const bad = (problem: string): never => {
    throw new SetupError(`${CONFIG_FILE}: ${problem}`);
  };
  const filled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
  if (typeof given !== "object" || given === null || Array.isArray(given)) return bad("it must be an object");
  for (const [key, value] of Object.entries(given)) {
    if (key === "$schema") continue;
    if (key === "match") {
      if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.entries(value).every((pair) => pair.every((one) => filled(one) && FIELD.test(one)))) {
        return bad('"match" must be an object such as { "signupSchema.fullName": "User.name" }');
      }
      config.match = value as Config["match"];
    } else if (key === "allow") {
      if (!Array.isArray(value)) return bad('"allow" must be a list');
      for (const one of value as Partial<Config["allow"][number]>[]) {
        if (!filled(one?.field) || !FIELD.test(one.field)) return bad('every item in "allow" needs a "field", such as "Log.message"');
        if (!filled(one.reason)) return bad(`"${one.field}" in "allow" needs a "reason"`);
      }
      config.allow = value as Config["allow"];
    } else if (key === "skip") {
      if (!Array.isArray(value) || !value.every(filled)) return bad('"skip" must be a list of globs');
      config.skip = value;
    } else if (key === "strictUnits") {
      if (typeof value !== "boolean") return bad('"strictUnits" must be true or false');
      config.strictUnits = value;
    } else return bad(`unknown setting "${key}"`);
  }
  return config;
}

/** Code that no user reaches, or that a program wrote. */
const SKIPPED = [
  "**/{node_modules,vendor,vendored,third_party,third-party,.yarn,.next,dist,build,out,coverage}/**",
  "**/{generated,__generated__,.prisma}/**", "**/*.{generated,gen}.*", "**/*.{min.js,d.ts,d.mts,d.cts}",
  "**/{__tests__,__mocks__,__fixtures__,e2e,cypress,playwright}/**", "**/{test,tests}/**", "**/*.{test,spec,stories,story,e2e}.*",
];

export function skipper(config: Config): (file: string) => boolean {
  const test = picomatch([...SKIPPED, ...config.skip], { dot: true, nocase: true });
  return (file) => test(file);
}
