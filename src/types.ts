import type { Max, Place } from "./zod.js";

export type { Max, Place } from "./zod.js";

/** From the outside to the inside. */
export type LayerName = "form" | "api" | "database";

export interface Layer extends Place {
  layer: LayerName;
  max: Max;
  /** How the limit is shown, such as "max 255" or "VarChar(100)". */
  text: string;
}

export interface Finding {
  /** A "problem" is a text that one layer accepts and a deeper one refuses. A "note" is only worth knowing. */
  kind: "problem" | "note";
  /** Such as `Staff.displayName`. */
  field: string;
  layers: Layer[];
  /** The lengths that fail. `to` is null when there is no end. */
  from: number;
  to: number | null;
  message: string;
  /** How the layers were matched: by following the code, by their names, or by the config file. */
  match: "code" | "name" | "config";
  /** Where the code saves the text. */
  saved: Place | null;
}

/** A field that was not compared. */
export interface Skipped extends Place {
  field: string;
  reason: string;
}

export interface Report {
  /** The commit that was compared with. Empty when everything was checked. */
  base: string;
  /** The commit that was checked, or "working folder". */
  head: string;
  findings: Finding[];
  /** How many fields were compared with the next layer. */
  compared: number;
  /** Matched fields with a limit that cannot be read from the code. */
  unclear: Skipped[];
  /** Fields that look like the same field, but could be another one. */
  possible: Skipped[];
  /** Fields of schemas that were not seen being saved. */
  unmatched: Skipped[];
  /** Findings that the config file allows. */
  allowed: number;
  /** With `base`: findings that were there before. */
  known: number;
  notes: string[];
  /** Files that could not be read. */
  unread: { file: string; problem: string }[];
}

export interface SourceFile {
  /** Path from the repo root, with forward slashes. */
  path: string;
  text: string;
}

/** Reads limits from one more library or kind of file. */
export interface LimitSource {
  layer: LayerName;
  matches(file: string): boolean;
  read(file: SourceFile): { model?: string; field: string; max: Max; line: number }[];
}

/** A problem the user can fix. Shown without a stack trace. */
export class SetupError extends Error {}
