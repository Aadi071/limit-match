// A small, complete plugin. Use it with: limit-match --plugin ./yup-plugin.mjs
// It reads schemas such as "const createStaffSchema = yup.object({ name: yup.string().max(255) })".

const SCHEMA = /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:\w+\.)?object\s*\(/;
const FIELD = /^\s*(\w+)\s*:\s*(.*)$/;

/** The limit in `yup.string().trim().max(255)`. */
function limitIn(code) {
  if (!/\bstring\s*\(/.test(code)) return undefined;
  const [, given] = /\.(?:max|length)\s*\(\s*([^,)]+)/.exec(code) ?? [];
  if (given === undefined) return /\.(?:test|matches|when|oneOf)\s*\(/.test(code) ? "unclear" : "none";
  // A plugin that does not know a number says so. It never guesses.
  return /^\d+$/.test(given.trim()) ? Number(given) : "unclear";
}

export default {
  layer: "api",

  matches: (file) => /\.[cm]?[jt]sx?$/.test(file),

  read({ text }) {
    if (!/from\s+["']yup["']/.test(text)) return [];
    const found = [];
    let [model, field] = [undefined, undefined];
    for (const [i, line] of text.split("\n").entries()) {
      const [, name] = SCHEMA.exec(line) ?? [];
      if (name) model = name;
      const [, key, code] = FIELD.exec(line) ?? [];
      if (key) found.push((field = { model, field: key, code, line: i + 1 }));
      else if (name || /^\s*}/.test(line)) field = undefined;
      // `.max(255)` can be on a line of its own.
      else if (field) field.code += line.trim();
    }
    return found.flatMap(({ code, ...one }) => {
      const max = limitIn(code);
      return max === undefined || one.model === undefined ? [] : [{ ...one, max }];
    });
  },
};
