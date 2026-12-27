/** Names are the same when only case, `_` and `-` differ: `displayName` and `display_name`. */
export const plain = (name: string): string => name.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

const words = (name: string): string[] => name.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Words that say what is done with a thing, and not which thing it is. */
const BEFORE = /^(z|zod|create|update|edit|new|add|insert|upsert|patch|save|register|submit|store|modify|base)$/i;
const AFTER = /^(schema|schemas|validator|validation|input|inputs|dto|form|forms|body|payload|request|req|data|values|params|fields|create|update|edit|insert|patch|base|zod|modal|dialog|page|editor|sheet|drawer|panel)$/i;

/** The thing that a schema or form is about: `createTicketSchema` and `TicketForm` are about `ticket`. */
export function subjectOf(name: string): string | undefined {
  const list = words(name);
  while (list.length && BEFORE.test(list[0]!)) list.shift();
  while (list.length && AFTER.test(list.at(-1)!)) list.pop();
  return list.length ? plain(list.join("")) : undefined;
}
