# Writing a plugin

A plugin reads limits from one more library or kind of file. It is a module whose default export is a plugin, or a list of them. Use it with `--plugin ./my-plugin.mjs`. It runs with the rights of the command, so only use plugins that you trust.

```ts
interface LimitSource {
  layer: "form" | "api" | "database";
  matches(file: string): boolean;
  read(file: { path: string; text: string }): {
    model?: string;
    field: string;
    max: number | "none" | "unclear";
    line: number;
  }[];
}
```

**`layer`** is where the limit applies.

**`matches`** says which files to read. It gets the path from the repo root, with forward slashes.

**`read`** returns the text fields in one file.

- `model` is the name of the schema, form or model, such as `createStaffSchema`, `StaffForm` or `Staff`. Without it, a field cannot be matched.
- `max` is a number, `"none"` when every length is accepted, or `"unclear"` when there is a limit that cannot be read. Never guess a number.
- `line` starts at 1.
- Throw when the file cannot be read. It is then listed as "Not read".

Limits from a plugin are matched **by name**: `createStaffSchema.displayName` in the API with `Staff.display_name` in the database. Words such as `create`, `update`, `Schema`, `Form` and `Input` around the name do not count. For other names, users add a `match` to their config file.

[`examples/yup-plugin.mjs`](../examples/yup-plugin.mjs) is a small, complete example.
