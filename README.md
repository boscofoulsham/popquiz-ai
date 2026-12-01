# popquiz-ai

A git pre-commit hook that asks you 3 short questions about your staged diff before the commit goes through.

Coding agents write more code than most of us read. Then it gets committed, and nobody on the team can say what it does: "comprehension debt". People keep asking how to deal with it ([Ask HN: How to deal with shipping AI-written code you don't understand?](https://news.ycombinator.com/item?id=50151036), [After two years of vibecoding, I'm back to writing by hand](https://news.ycombinator.com/item?id=46765460)), and someone has already shown a quiz hook for it, with no public repo ([Show HN: Sphinx – A hook that quizzes you on your AI's code before shipping](https://news.ycombinator.com/item?id=50137950)). This is an open one you can install in one line.

<!-- demo.gif: record with vhs demo.tape -->

```text
$ git commit -m 'merge duplicate cart items, add coupons'

popquiz: 3 questions about what you're committing (+12/-3 in 1 file). Press Enter (or type skip) to skip one.

1/3  What happens in `addItem` if `item` is null or missing? (src/cart.js:5)
> it returns the cart unchanged

2/3  Explain the change to `total` in src/cart.js. What does it do now that it didn't before?
> total now takes a coupon and runs it through applyDiscount

3/3  Explain the change to `addItem` in src/cart.js. What does it do now that it didn't before?
> 

PASS 2/3  2/3 answered. No LLM checked them, so any answer counts.
[main 2fd0ae0] merge duplicate cart items, add coupons
 1 file changed, 12 insertions(+), 3 deletions(-)

$ npx popquiz-ai stats
quizzes: 1   passed: 1   failed: 0   skipped by you: 0   blocked: 0
pass rate: 100%

week       quizzes  pass rate
2026-W49        1  ########## 100%
```

That run used the built-in questions (no LLM), so it's reproducible: `sh demo/setup.sh` builds the same repo. With `claude` or `codex` installed, the model writes the questions from your diff and grades your answers against it.

## Quickstart

```sh
cd your-repo
npx popquiz-ai init
git add -A && git commit -m "whatever the agent just did"
```

`init` tells you what it did and which LLM it will use:

```text
popquiz: installing into ~/code/my-app (plain git hook)
  - write .git/hooks/pre-commit
  - write .popquiz.json (mode: soft, provider: claude)
  - create .popquiz/ for the local log (it ignores itself, your .gitignore is not touched)

Questions and grading: your Claude Code CLI (`claude -p`).
Your staged diff and your answers go there and nowhere else.

Done. Commit as usual. Diffs under 10 changed lines are skipped (minLines in .popquiz.json).
```

Add `--dry-run` to see the plan without writing anything. In a JavaScript project, `npm i -D popquiz-ai` too, so the hook runs the local copy instead of going through `npx`. Needs Node 18+ and git.

To remove it: `npx popquiz-ai uninstall` (puts back any hook you had before; keeps your settings and log).

## How it works

1. `init` installs a pre-commit hook. Plain git gets `.git/hooks/pre-commit` (or wherever `core.hooksPath` points). If you use husky or lefthook, it adds itself there instead. It never overwrites a hook: an existing `pre-commit` is renamed to `pre-commit.legacy` and still runs first, and if it fails, the commit stops there as before.
2. On commit, the hook reads `git diff --cached`. Lockfiles, minified files, snapshots, binaries and `.popquiz.json` don't count.
3. It skips the quiz (and logs why) for diffs under `minLines` changed lines, merges, rebases, cherry-picks and reverts, when `CI` is set, and when there's no terminal to ask in.
4. It writes 3 questions. In order of preference it uses:
   - your own agent CLI: `claude -p --output-format json --tools "" --strict-mcp-config --no-session-persistence` ([Claude Code headless docs](https://code.claude.com/docs/en/headless)) or `codex exec --ephemeral --sandbox read-only --skip-git-repo-check -` ([Codex non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)), with the prompt on stdin and tools off;
   - an API key: `ANTHROPIC_API_KEY` (Messages API, `claude-haiku-5-5`) or `OPENAI_API_KEY` (Responses API, `gpt-6-luna`);
   - no LLM at all: questions built from the diff, such as "what happens if `x` is null" for a new null check, "why does `f` exit early" for a new guard clause, "explain the change to `f`" for the biggest edited functions, and "what is this new file for".
5. You answer in the terminal. Press Enter (or type `skip`) to skip a question.
6. The LLM grades the answers against the diff with a lenient rubric (the gist is enough; "I don't know" and wrong answers fail) and prints a one-line verdict. Without an LLM, any non-empty answer passes. By default you need 2 of 3.
7. Every result goes into `.popquiz/log.jsonl`. `npx popquiz-ai stats` shows your pass rate per week.

If the LLM call fails or times out, popquiz falls back to the built-in questions or accepts non-empty answers, and says so. If popquiz itself crashes or can't start (no node, offline `npx`), the commit goes through with a warning. Only a failed quiz in `strict` mode, or Ctrl-C, stops a commit. It's meant to slow you down a little, not to break your git.

## Modes

| mode | when you fail or skip everything |
| --- | --- |
| `soft` (default) | warns, logs it, commit goes through |
| `strict` | commit is blocked; your changes stay staged so you can retry |
| `off` | nothing runs, nothing is logged |

Set it in `.popquiz.json`, with `init --mode strict`, or for one commit with `POPQUIZ_MODE=soft git commit ...`.

## Where your code goes

Only to the one LLM provider you configured, and only when a quiz actually runs: the staged diff (cut at 30,000 characters) when writing questions, then the diff plus your answers when grading. Nothing goes anywhere when the quiz is skipped, in `off` mode, or with `provider: "none"`. No telemetry, no other network calls. The one exception is the hook falling back to `npx --yes popquiz-ai` to fetch popquiz itself if you haven't installed it.

`init` writes the provider it detected into `.popquiz.json`. If that provider later goes missing (say a teammate doesn't have `claude`), popquiz uses the built-in questions. It never switches to a different provider on its own.

The log stays on your machine: `.popquiz/` contains its own `.gitignore` (`*`), so it's never committed and your `.gitignore` isn't edited.

## Settings

`.popquiz.json` in the repo root:

| key | default | what it does |
| --- | --- | --- |
| `mode` | `"soft"` | `soft`, `strict` or `off` |
| `provider` | detected at init | `auto`, `claude`, `codex`, `anthropic`, `openai` or `none` |
| `model` | provider default | passed as `--model` to the CLIs, or as the API model |
| `questions` | `3` | 1 to 5 |
| `passMark` | `2` | answers that must pass |
| `minLines` | `10` | skip diffs with fewer changed lines |
| `maxDiffChars` | `30000` | diff is cut here before it's sent |
| `timeoutSeconds` | `90` | per LLM call |
| `ignore` | `[]` | extra globs to leave out, e.g. `["src/generated/**"]` |

Environment: `POPQUIZ_MODE`, `POPQUIZ_PROVIDER`, `POPQUIZ_MODEL`, `POPQUIZ_MIN_LINES` override the file. `POPQUIZ_SKIP=1` skips one commit (logged). `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` point the API calls at a proxy. `POPQUIZ_ANSWERS='["a","b","c"]'` feeds scripted answers instead of asking, which is how the tests drive real `git commit` runs.

## Limits

- **It's a speed bump, not a lock.** `git commit --no-verify` skips it, and so does anything else that skips hooks.
- **It needs a terminal.** Git gives hooks no stdin, so popquiz opens `/dev/tty`, like lefthook's `interactive` option. GUI git clients, IDE commit buttons, cron jobs and coding agents committing for you have no terminal, so those commits are skipped and logged as `no-tty`. On Windows the quiz always skips for the same reason (not tested there).
- **Grading is an LLM's opinion.** It's lenient on purpose and can be wrong in both directions. Without an LLM, answers aren't checked at all; you're only made to look at the diff.
- **What was checked against real tools, and what wasn't.** Claude Code flags were checked against the docs and the installed CLI (v2.1.333 parses them and returns the documented JSON), but no logged-in account was available while building this, so no real question has been generated through it yet. Codex flags come from its docs only; `codex` wasn't installed. The Anthropic and OpenAI calls follow the current API docs (Anthropic version header `2026-10-21`) and are tested against a local mock server, not the live APIs. Default model IDs are correct as of December 2026; set `model` if they move.
- **Speed.** Each quiz makes two LLM calls (questions, then grading). Through an agent CLI that includes its start-up time. Not measured yet, so no numbers here.
- `claude -p` without `--bare` still loads your Claude Code settings and project hooks. popquiz doesn't use `--bare` because bare mode ignores your subscription login and needs an API key.
- Function names in the built-in questions come from regexes covering JS/TS, Python, Go, Rust, Ruby, Java/C#-style code. Other languages get file-and-line questions.
- Big diffs are cut at `maxDiffChars`, so the model only sees the start.
- lefthook: popquiz only edits a YAML config that has no `pre-commit:` section yet. Otherwise it prints the snippet for you to paste. husky: hooks in `.husky/` only run once husky is set up in the clone (`npx husky`).

## Development

```sh
npm test
```

No dependencies. The tests build real temp repos and run real `git commit`, with a fake `claude`/`codex` on `PATH` (`test/fixtures/fake-agent.mjs`) and a local HTTP server standing in for the APIs. On Linux, one test types answers into a real pseudo-terminal with `script`.

## Licence

MIT. See [LICENSE](LICENSE).
