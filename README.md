# popquiz-ai

A git pre-commit hook that asks you 3 short questions about your staged diff before the commit goes through.

Coding agents write more code than most of us read. Then it gets committed, and nobody on the team can say what it does: "comprehension debt". People keep asking how to deal with it ([Ask HN: How to deal with shipping AI-written code you don't understand?](https://news.ycombinator.com/item?id=50151036), [After two years of vibecoding, I'm back to writing by hand](https://news.ycombinator.com/item?id=46765460)), and someone has already shown a quiz hook for it, with no public repo ([Show HN: Sphinx – A hook that quizzes you on your AI's code before shipping](https://news.ycombinator.com/item?id=50137950)). This is an open one you can install in one line.

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes).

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
[main a47e30c] merge duplicate cart items, add coupons
 1 file changed, 12 insertions(+), 3 deletions(-)

$ npx popquiz-ai stats
quizzes: 1   passed: 1   failed: 0   skipped by you: 0   blocked: 0
pass rate: 100%

week       quizzes  pass rate
2026-W49        1  ########## 100%
```

That run used the built-in questions (no LLM), so it's reproducible: `sh demo/setup.sh` builds the same repo. If you choose a provider (`--provider claude`, `codex`, `anthropic` or `openai`), the model writes the questions from your diff and grades your answers against it.

## Quick start (about 5 minutes)

You need [Node.js 22 or newer](https://nodejs.org/en/download) and [git](https://git-scm.com/downloads). No API key and no account. The quick start uses the built-in questions, so nothing is sent anywhere.

### 1. Get the code

```sh
git clone https://github.com/boscofoulsham/popquiz-ai.git
cd popquiz-ai
node bin/popquiz-ai.js --version
```

You should see `0.1.0`. There is nothing to install: popquiz has no dependencies, so no `npm install` is needed.

### 2. Make a practice repo

```sh
cd "$(sh demo/setup.sh)"
node_modules/.bin/popquiz-ai init --provider none
```

The first command builds a throwaway repo in your temp folder, with one change already staged, and moves you into it. The second installs the hook there. Real output (excerpt):

```text
popquiz: installing into /tmp/popquiz-demo.ILRszL (plain git hook)
  - write .git/hooks/pre-commit
  - write .popquiz.json (mode: soft, suggested provider: none)
  - choose provider none for this clone (git config --local popquiz.provider none)

Done. Commit as usual (mode: soft). Commits with fewer than 10 changed lines are skipped (minLines in .popquiz.json).
```

### 3. Try it

Use a normal terminal window. Do not run this from inside a Claude Code session: popquiz sees the agent and skips the quiz (see Limits).

```sh
git commit -m 'merge duplicate cart items, add coupons'
```

Answer each question in your own words and press Enter. Press Enter on its own to skip one. You need 2 of 3. Real output from this repo:

```text
popquiz: 3 questions about what you're committing (+12/-3 in 1 file). Press Enter (or type skip) to skip one.

1/3  What happens in `addItem` if `item` is null or missing? (src/cart.js:5)
> it returns the cart unchanged

2/3  Explain the change to `total` in src/cart.js. What does it do now that it didn't before?
> total now takes a coupon

3/3  Explain the change to `addItem` in src/cart.js. What does it do now that it didn't before?
> 

PASS 2/3  2/3 answered. No LLM checked them, so any answer counts.
```

### 4. See your results

```sh
node_modules/.bin/popquiz-ai stats
```

```text
quizzes: 1   passed: 1   failed: 0   skipped by you: 0   blocked: 0
pass rate: 100%
```

### 5. Optional: let Claude write and grade the questions

You need the [Claude Code CLI](https://code.claude.com/docs/en/overview), logged in. Check it first with `echo hi | claude -p`. Then, in the practice repo:

```sh
node_modules/.bin/popquiz-ai init --provider claude
```

From then on your staged diff and your answers go to Claude through that CLI, and nowhere else. You can also use `codex`, or an API key (`anthropic` with `ANTHROPIC_API_KEY`, `openai` with `OPENAI_API_KEY`). See [Where your code goes](#where-your-code-goes).

### 6. Use it in your own repo, or remove it

To use it for real, follow [Install in your own repo](#install-in-your-own-repo). To remove it from the practice repo:

```sh
node_modules/.bin/popquiz-ai uninstall
```

### If something goes wrong

| What you see | Why | Fix |
| --- | --- | --- |
| `popquiz: skipped (a coding agent is committing).` | You committed from inside a Claude Code session. | Run `git commit` in a normal terminal window. |
| `popquiz: not inside a git repository` | You ran `init` outside a repo. | `cd` into the practice repo (step 2), or run `git init`. |
| `node: command not found`, or a syntax or version error | Node is missing or older than 22. | Install [Node.js 22 or newer](https://nodejs.org/en/download), then check with `node -v`. |
| No questions appear and the commit goes straight through | The change is under 10 lines, you used `--no-verify`, or there is no terminal (a GUI or IDE commit button). | Use the practice repo and `git commit` in a terminal. The skip reason is logged in `.popquiz/log.jsonl`. |
| `claude` fails, or you get built-in questions after choosing `claude` | The CLI is missing or not logged in. | Run `echo hi \| claude -p` and log in if it asks. |
| `popquiz: unknown command` | Typo in the command. | Run `node bin/popquiz-ai.js --help` for the list. |

## Install in your own repo

```sh
cd your-repo
npm i -D popquiz-ai             # or: npm i -g popquiz-ai (any repo, any language)
npx popquiz-ai init --provider claude
git add -A && git commit -m "whatever the agent just did"
```

Pick the provider yourself: `claude` (your Claude Code CLI), `codex` (your Codex CLI), `anthropic` or `openai` (an API key in `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`), or `none`. Your choice is saved for this clone only, with `git config --local popquiz.provider`, never in a file you commit. Plain `npx popquiz-ai init` means `none` (built-in questions, nothing sent anywhere), unless you already chose a provider in this clone: `uninstall` keeps that choice and says how to clear it. `init` tells you which CLIs or keys it found if you want to switch.

`init` tells you what it did and where your code will go (real output):

```text
popquiz: installing into /tmp/tmp.puWSBhN49Y/my-app (plain git hook)
  - write .git/hooks/pre-commit
  - write .popquiz.json (mode: soft, suggested provider: claude)
  - choose provider claude for this clone (git config --local popquiz.provider claude)
  - create .popquiz/ for the local log (it ignores itself, your .gitignore is not touched)
  ! Check that `claude -p` works on this machine (try: echo hi | claude -p). If it fails, every quiz falls back to built-in questions.

Questions and grading: your Claude Code CLI (`claude -p --safe-mode`).
Your staged diff (minus ignored files) and your answers go there and nowhere else.

Done. Commit as usual (mode: soft). Commits with fewer than 10 changed lines are skipped (minLines in .popquiz.json).
```

Add `--dry-run` to see the plan without writing anything. Install popquiz (locally or globally) as shown: it keeps commits fast. Without it, the hook falls back to `npx --yes popquiz-ai@<this version>`, gives that 8 seconds to find or download the package, then skips the quiz for that commit. If you install it locally, make sure `node_modules/` is in `.gitignore` (`init` warns if it isn't). Needs Node 22+ and git.

To remove it: `npx popquiz-ai uninstall`. It puts back any hook you had before (also if popquiz's own hook was already deleted or replaced by another tool) and keeps your settings and log. If you edited popquiz's hook, it leaves the hook alone and tells you what to delete.

## How it works

1. `init` installs a pre-commit hook. Plain git gets `.git/hooks/pre-commit` (or wherever `core.hooksPath` points, if that's inside the repo). husky and lefthook users get a block in their own config instead. It never overwrites a hook: an existing `pre-commit` is renamed to `pre-commit.popquiz-prev` and still runs first, and if it fails, the commit stops there as before.
   - Using the [pre-commit framework](https://pre-commit.com)? popquiz leaves its hook alone and prints a `repo: local` entry for `.pre-commit-config.yaml`; it fails open like the git hook. If you run `pre-commit install` after popquiz instead, that works too (pre-commit chains to popquiz), and `init` won't ask you to add a second entry.
   - A global `core.hooksPath` (shared by all your repos) is only used with `--shared-hooks`, and `init` says so.
2. On commit, the hook reads `git diff --cached`. Lockfiles, `node_modules/`, `vendor/`, `dist/`, `build/`, `coverage/`, generated and minified files, snapshots, binaries, `.popquiz.json` and your own `ignore` globs don't count and are never sent.
3. It skips the quiz (prints one line, logs why) for diffs under `minLines` changed lines, merges, rebases, cherry-picks and reverts, when `CI` is set, when there's no terminal to ask in, when the commit runs from a background job (say `git gui &`), and when a coding agent is committing (see Limits).
4. It writes 3 questions with the provider you chose on this machine:
   - `claude`: `claude -p --output-format json --tools "" --strict-mcp-config --no-session-persistence --safe-mode` ([headless docs](https://code.claude.com/docs/en/headless), [CLI reference](https://code.claude.com/docs/en/cli-reference)). `--safe-mode` means your CLAUDE.md, hooks, plugins and MCP servers don't load, but your login still works.
   - `codex`: `codex exec --ephemeral --sandbox read-only --skip-git-repo-check --ignore-user-config --ignore-rules -` ([non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode), [CLI reference](https://learn.chatgpt.com/docs/cli/reference)).
   - Both run in an empty temp folder with the prompt on stdin, and are killed (whole process group) if they pass `timeoutSeconds`.
   - `anthropic`: Messages API, `claude-haiku-5-5`. `openai`: Responses API, `gpt-6-luna`.
   - `none`: questions built from the diff, such as "what happens if `x` is null" for a new null check, "why does `f` exit early" for a new guard clause, "explain the change to `f`" for the biggest edited functions, and "what is this new file for".
5. You answer in the terminal. Press Enter (or type `skip`) to skip a question. Ctrl-C cancels the commit. Ctrl-Z stops the whole commit like any other job: `fg` brings the question back with the answer timer restarted, and `bg` counts as handing the terminal to another job (see Limits).
6. The LLM grades the answers against the diff with a lenient rubric (the gist is enough; "I don't know" and wrong answers fail) and prints a one-line verdict. The diff is marked as untrusted data in the prompt, and an empty answer never passes whatever the model says. Without an LLM, any non-empty answer passes. By default you need 2 of 3.
7. Every result goes into `.popquiz/log.jsonl`. `npx popquiz-ai stats` shows your pass rate per week.

If the LLM call fails or times out, popquiz falls back to the built-in questions or accepts non-empty answers, and says so. If popquiz itself crashes or can't start (no node, offline `npx`), the commit goes through with a `could not run` warning. If popquiz is killed mid-quiz with SIGTERM or SIGHUP (say `kill <pid>` from another terminal), it logs `killed`: `soft` lets the commit through with a `stopped by a signal (exit 143)` warning, and `strict` blocks it with your changes still staged. Killing the whole commit (closing the terminal, `kill %1`) stops git too, so nothing is committed. Only a failed quiz in `strict` mode (or, in `strict` mode, a quiz cut off because another job took the terminal or popquiz was killed), or Ctrl-C, stops a commit. It's meant to slow you down a little, not to break your git.

Overhead, measured on the Linux build machine (median of 9 commits, local install, provider `none`): a plain `git commit` took 143 ms; with the hook, a skipped tiny commit took 357 ms and a full 3-question quiz with scripted answers took 410 ms, so roughly 0.2 to 0.3 s before any LLM time. LLM calls add whatever your provider takes; that wasn't measurable here.

## Modes

| mode | when you fail or skip everything |
| --- | --- |
| `soft` (default) | warns, logs it, commit goes through |
| `strict` | commit is blocked; your changes stay staged so you can retry |
| `off` | nothing runs, nothing is logged |

Set it in `.popquiz.json`, with `init --mode strict`, or for one commit with `POPQUIZ_MODE=soft git commit ...`.

## Where your code goes

Nowhere, unless you choose a provider on this machine with `npx popquiz-ai init --provider X`. That writes `git config --local popquiz.provider X`, which lives in your clone's `.git/config` and is never committed. Then your code goes only to that one provider, and only when a quiz actually runs: the staged diff (minus ignored files, cut to fit 30,000 characters, shared fairly between files) when writing questions, then the diff plus your answers when grading. Nothing is sent when the quiz is skipped, in `off` mode, or with provider `none`. No telemetry, no other network calls. The one exception is the hook fetching popquiz itself with `npx --yes popquiz-ai@<version>` if you haven't installed it.

A `.popquiz.json` that someone else committed can only suggest a provider. popquiz mentions the suggestion ("this repo suggests claude ... npx popquiz-ai init --provider claude") and uses built-in questions until you choose. The same goes for `"provider": "auto"` in the file. `POPQUIZ_PROVIDER` in your own environment also counts as choosing.

Two things in committed files still apply once you've chosen. `model` in a shared `.popquiz.json` is used with your provider and your account, so a teammate's file can pick a pricier model (`POPQUIZ_MODEL` overrides it). And a committed husky or lefthook config is a script you run, so it could set `POPQUIZ_PROVIDER` (or anything else) for the hook; popquiz can't guard against that, so read those files like any other code you run.

The hook is shared by every branch and worktree, but `.popquiz.json` is a file in your checkout. On a branch or worktree that doesn't have it, popquiz uses the built-in questions and sends nothing. If your chosen provider goes missing, it also falls back to built-in questions. It never picks a different provider on its own.

The log stays on your machine: `.popquiz/` contains its own `.gitignore` (`*`), so it's never committed and your `.gitignore` isn't edited.

## Settings

`.popquiz.json` in the repo root:

| key | default | what it does |
| --- | --- | --- |
| `mode` | `"soft"` | `soft`, `strict` or `off` |
| `provider` | `"none"` | a suggestion for your team only; what's used is `git config --local popquiz.provider` (`none`, `claude`, `codex`, `anthropic`, `openai`, `auto`), set by `init --provider` |
| `model` | provider default | passed as `--model` to the CLIs, or as the API model |
| `questions` | `3` | 1 to 5 |
| `passMark` | `2` | answers that must pass |
| `minLines` | `10` | skip diffs with fewer changed lines |
| `maxDiffChars` | `30000` | most diff text sent per call |
| `timeoutSeconds` | `90` | per LLM call (at most 600) |
| `answerTimeoutSeconds` | `120` | no keypress for this long and the quiz is skipped (at most 600) |
| `agentWaitSeconds` | `10` | in a shell that looks like an agent's, how long to wait for a first keypress |
| `agentEnv` | `[]` | extra environment variable names that mean "an agent is committing" |
| `ignore` | `[]` | extra globs to leave out of the quiz and out of what is sent, e.g. `["src/generated/**"]` |
| `ignoreDefaults` | `true` | `false` stops skipping lockfiles, `node_modules/`, `dist/`, `build/` and so on |

`init --mode` on an existing `.popquiz.json` changes only that key and says so. `init --provider` changes only your local git config, not the shared file.

Environment: `POPQUIZ_MODE`, `POPQUIZ_PROVIDER`, `POPQUIZ_MODEL`, `POPQUIZ_MIN_LINES` override the file. `POPQUIZ_SKIP=1` skips one commit (logged). `POPQUIZ_AGENT=1` marks a shell as an agent's. `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` point the API calls at a proxy. `POPQUIZ_ANSWERS='["a","b","c"]'` feeds scripted answers instead of asking, which is how the tests drive real `git commit` runs.

## Limits

- **It's a speed bump, not a lock.** `git commit --no-verify` skips it, and so does anything else that skips hooks. SIGKILL (`kill -9`) can't be caught, so killing popquiz that way lets the commit through with the `stopped by a signal (exit 137)` warning even in `strict`, and nothing is logged. It can also leave your terminal not echoing what you type; run `stty sane` to fix it.
- **It needs a person at a terminal.** Git gives hooks no stdin, so popquiz opens `/dev/tty`, like lefthook's `interactive` option. GUI git clients, IDE commit buttons and cron jobs have no terminal, so those commits are skipped and logged as `no-tty`. A commit from a background job that still owns the terminal (`git gui &`) is skipped as `background` before popquiz touches the terminal (it checks the terminal's foreground process group, like `ps -o tpgid=`); otherwise the kernel would stop the job. If another job takes the terminal while a question is open, popquiz notices within half a second (straight away after Ctrl-Z and `bg`), from then on doesn't read from or write to the terminal, and logs `tty-lost`. So after `bg`, typing in your shell can't stop the commit again; the one gap is a key typed for the other job inside that half second, which could pause the commit until `fg`. Then `soft` lets the commit through, `strict` blocks it with your changes still staged. One catch: when it exits, Node itself puts back the terminal mode it started with if stderr is the terminal, so the shell that took over can have its mode reset until its next prompt. On Windows the quiz always skips (not tested there).
- **Agent detection is a heuristic.** Inside a Claude Code tool call, `CLAUDE_CODE_CHILD_SESSION=1` is set ([env-vars docs](https://code.claude.com/docs/en/env-vars)) and the quiz is skipped. `CLAUDECODE=1` is also set in IDE terminals where a person may be typing, and `AI_AGENT`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED` and `GEMINI_CLI` are seen in practice but not documented, so with those popquiz waits `agentWaitSeconds` (10 s) for a first keypress, then skips. Other agents: add their variable to `agentEnv`, or rely on the 2-minute `answerTimeoutSeconds`. Every skip is logged, but in `strict` mode it does mean an unanswered quiz lets the commit through.
- **Codex is an agent, not a plain model call.** Even read-only and started in an empty folder, `codex exec` can run read-only commands, so it could read files outside the diff if the model chose to. `claude` runs with tools off. The API providers only ever get the prompt.
- **Grading is an LLM's opinion.** It's lenient on purpose and can be wrong in both directions. Without an LLM, answers aren't checked at all; you're only made to look at the diff.
- **What was checked against real tools, and what wasn't.** Claude Code flags (including `--safe-mode`) were checked against the docs and the installed CLI (v2.1.333 accepts them and returns the documented JSON), but no logged-in account was available while building this, so no real question has been generated through it yet. Codex flags come from its docs only; `codex` wasn't installed. The Anthropic and OpenAI calls follow the current API docs (Anthropic version header `2026-10-21`) and are tested against a local mock server, not the live APIs. Default model IDs are correct as of December 2026; set `model` if they move. The pre-commit framework cases were tested with pre-commit 4.7.0.
- **Speed.** Each quiz makes two LLM calls (questions, then grading), and through an agent CLI that includes its start-up time. Without a local or global install, the `npx` fallback adds a package lookup to every commit (the review measured 6 s for it before the package was published), capped at 8 s, after which that commit skips the quiz.
- If `claude` is installed but not logged in, every quiz prints its error and falls back to built-in questions. `init` reminds you to check `echo hi | claude -p`.
- Function names in the built-in questions come from regexes covering JS/TS, Python, Go, Rust, Ruby, Java/C#-style code. Other languages get file-and-line questions.
- Very big diffs are cut to fit `maxDiffChars`, so the model sees only part of the biggest files. Diffs over 64 MB are skipped (logged as `diff-too-large`).
- lefthook: popquiz only edits a YAML config that has no `pre-commit:` section yet. Otherwise it prints a snippet (both the `commands:` and `jobs:` forms) for you to paste. husky: hooks in `.husky/` only run once husky is set up in the clone (`npx husky`).
- Other hook tools can take over after popquiz is installed: husky points `core.hooksPath` elsewhere, lefthook moves the existing hook to `pre-commit.old`, simple-git-hooks rewrites it on every `npm install`. popquiz then quietly stops running. Run `npx popquiz-ai init` again afterwards, or use that tool's own config.

## Development

```sh
npm test
```

No dependencies. `npm test` points `TMPDIR` at one fresh folder, deletes it afterwards, and fails if any test process is still running. The tests build real temp repos and run real `git commit`, with a fake `claude`/`codex` on `PATH` (`test/fixtures/fake-agent.mjs`) and a local HTTP server standing in for the APIs. On Linux, a few tests type into a real pseudo-terminal (with `script`, or an interactive bash under Python's `pty` for Ctrl-Z, `fg` and `bg`), and the pre-commit framework tests run if `pre-commit` is installed (husky, lefthook and simple-git-hooks tests run if those are on `PATH` or in `POPQUIZ_HOOK_TOOLS`). `test/review/` holds the tests from three rounds of independent review.

## Licence

MIT. See [LICENSE](LICENSE).
