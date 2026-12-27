# limit-match

Find text limits that disagree between your form, API and database, before a user finds them.

The API accepts a name of 255 characters. The database column has room for 100. Both files look right on their own, and the error only comes when somebody types a long name. `limit-match` reads both, follows the text from one to the other, and tells you which lengths fail.

```
$ npx limit-match

1 problem, 1 note

  Staff.displayName
    Form      app/staff/page.tsx:9      max 255
    API       app/api/staff/route.ts:5  max 255
    Database  prisma/schema.prisma:8    VarChar(100)
    Text of 101 to 255 characters passes the API and fails in the database
    Saved in app/api/staff/route.ts:11

  Staff.jobTitle  note
    Form      app/staff/page.tsx:10     no limit
    API       app/api/staff/route.ts:6  max 80
    Nothing stops the user at 80 characters while typing. The API refuses a longer text later

Compared 2 fields.
```

It only reads files. It never runs your code, never changes a file, and does not use the network, except to fetch a missing base commit and to write the comment in GitHub Actions.

## Use it

You need Node 22.12 or newer, and a Git repo.

```sh
npx limit-match                 # everything
npx limit-match --base main     # only what your branch adds
```

| Option | Meaning |
|---|---|
| `-b, --base` | Only report what is new or worse since this branch, tag or commit |
| `--head` | Check this branch, tag or commit instead of the working folder |
| `-d, --dir` | A folder in the repo. Default: the current one |
| `-p, --plugin` | Read limits from one more library. See [Writing a plugin](docs/plugins.md) |
| `-f, --format` | `text`, `json`, or `github` (job summary and pull request comment) |
| `--verbose` | Also list what was not compared, and why |

The exit code is 0 without problems, 1 with at least one problem, and 2 when the check could not finish. Notes do not change it. JSON output follows [`schema/report.schema.json`](schema/report.schema.json).

### In GitHub Actions

```yaml
name: Text limits
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  limit-match:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npx limit-match --format github
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

In a pull request, only new problems are reported, so an old project can start without fixing everything first. One comment is kept up to date, and none is made when nothing is wrong. Pull requests from forks may not write comments, so for those the result is in the job summary only. Use the `pull_request` trigger; `pull_request_target` is refused.

## What it reads

| Layer | What |
|---|---|
| Form | `maxLength` in JSX and HTML, as a number, a text or a constant |
| API | Zod 3 and 4: `.max()`, `.length()`, constants, helpers, and schemas made from others with `.extend()`, `.pick()`, `.merge()` and so on |
| Database | Prisma 5 to 8: `@db.VarChar(100)` and the like, and the size a column gets **without** a type: 191 in MySQL and MariaDB, 1000 in SQL Server |

The sizes without a type are easy to miss. With MySQL, `title String` is `VARCHAR(191)`, so `.max(200)` is too much.

## How it knows that two fields belong together

1. **It follows the code.** From `schema.parse(...)` through variables, functions and files to `prisma.staff.create({ data })`. From an input through `useState` and `fetch("/api/staff")` to the Next.js route, or through `zodResolver(schema)`. Other names on the way do not matter.
2. **By name**, when the code cannot be followed: `createStaffSchema.displayName` and `Staff.display_name`. Both the model and the field have to agree. The report then says "matched by name".
3. **By your config file**, which always wins.

When it is not certain, it is not a problem. These fields are counted, and `--verbose` lists them:

- **Unclear limit**: the number comes from an environment variable, or the code checks the text by itself, as in `if (!isColor(text))`.
- **Possible match**: only the name of the field agrees.
- **Not seen being saved**: a schema for something else, or a way to the database that could not be followed.

## Problems and notes

| | |
|---|---|
| The API accepts more than the database | Problem |
| The form accepts more than the API | Problem |
| The API has no limit, and the database has one | Problem |
| The form has no limit, and the API has one | Note: nothing breaks, but the user finds out late |

Ids without a limit in the API are not reported, because the server makes them or they have to match a row.

## Config

`limit-match.config.json` at the top of the repo:

```json
{
  "match": { "signupSchema.fullName": "User.name" },
  "allow": [{ "field": "Log.message", "reason": "Cut to 500 before saving" }],
  "skip": ["legacy/**"],
  "strictUnits": false
}
```

- `match`: fields that belong together.
- `allow`: fields that may differ. Without a reason, the check stops with an error.
- `skip`: files that are not read. Tests, generated files and `node_modules` are always skipped.
- `strictUnits`: also tell when two **equal** limits count in another way. A 😀 counts as 1 in Zod 4, and as 2 in the browser, in Zod 3 and in SQL Server.

## Limits

- Only texts are compared, not numbers, lists or files.
- Only writes with the Prisma client are followed. Raw SQL and classes with injected services are not, so in NestJS most fields end up under "not seen being saved".
- SQLite does not enforce sizes, and Prisma gives it none, so nothing is reported for it.
- A limit that was changed by hand in the database, and not in the Prisma schema, is not known.
- Files over 1 MB are not read. The report lists them.

## Other tools

[`prisma-zod-consistency`](https://www.npmjs.com/package/prisma-zod-consistency) also compares Zod with Prisma, and checks more than lengths, such as enums and whole numbers. `limit-match` is only about lengths, and adds forms, the sizes of columns without a type, and following the code from the check to the write. If you generate Zod schemas from your Prisma schema, you need neither for those fields.

## Contributing

Bug reports, ideas and plugins are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
