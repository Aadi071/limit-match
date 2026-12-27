# Contributing

Thank you for helping. Small pull requests are the easiest to review.

## Set up

```sh
npm ci
npm test
npm run typecheck
npm run build && node dist/cli.js --dir path/to/a/repo --verbose
```

Tests and type checks build first, because the tests run the built code.

## The one rule

**When in doubt, stay silent.** A check with false alarms gets turned off. A value that cannot be worked out is "unknown", and a limit that cannot be read is "unclear". Neither is ever guessed.

## Where things are

| File | Job |
|---|---|
| `src/run.ts` | The steps of a check, in order |
| `src/code/values.ts` | Follows a value through variables, functions and files |
| `src/code/project.ts`, `scopes.ts`, `read.ts` | Imports, names and syntax of the checked code |
| `src/zod.ts` | What each part of Zod means for the length of a text |
| `src/prisma.ts` | Columns, their sizes, and the defaults of each database |
| `src/writes.ts` | Where the code saves something with Prisma |
| `src/forms.ts`, `src/html.ts` | Inputs, and the schema that checks what was typed |
| `src/guards.ts` | Texts that the code checks by itself |
| `src/names.ts` | Matching by name |
| `src/compare.ts` | Decides what is a problem, a note, or not certain |
| `src/config.ts` | The config file, and the files that are always skipped |
| `src/git.ts` | All use of Git |
| `src/report.ts`, `src/github.ts` | Text, comment and job summary |

## Tests

`test/requirements.test.ts` has the promises of the tool, one by one, with the real command and real Git repos. `test/unit.test.ts` has the details, and runs in memory. After every run of the tool, the tests check that the repo did not change. A bug fix needs a test that fails without it.

## Good first contributions

- A result that is wrong, or a problem that was missed
- A [plugin](docs/plugins.md) for another library, such as Valibot, Drizzle or Joi
- Another way to send a form, such as `useSWRMutation` or React Router actions
- API routes of another framework, which `Routes` in `src/forms.ts` finds by file name for Next.js
