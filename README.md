# evidence-guard

A purely mechanical Claude Code plugin for the **code → verify → commit/PR** workflow. Instead of matching prose phrases with regex, it binds verification results to the exact **Git tree SHA** (`treeHash`) via tamper-resistant receipts stored inside `<git-dir>/evidence-guard.json`.

## How it works

- **SessionStart (`session-start`)**: injects `RULE.md` into the session context.
- **Verify runner (`verify`)**: Claude must run real checks through `guard.mjs verify -- <cmd>` (or `--all` when `.evidence-guard.json` exists).
  - Refuses trivial no-op commands (`echo`, `true`, `pwd`, `ls`, `git status`, `git diff`, etc.).
  - Executes the command, streams output, computes the canonical Git working tree hash (`HEAD^{tree}` fast path on clean trees, or `git add -A` + `git write-tree` using a temporary `GIT_INDEX_FILE` when dirty), and saves a receipt in `<git-dir>/evidence-guard.json`.
  - Editing even 1 byte afterwards changes `treeHash` and immediately makes previous receipts stale.
- **Hard Gate (`PreToolUse` on `Bash`)**:
  - Intercepts `git commit`, `git push`, `git merge`, `gh pr create`, `gh pr merge`, and direct tampering with `evidence-guard.json`.
  - Denies execution if any required check is missing, failed (`exitCode !== 0`), stale (`treeHash` mismatch), or used a different command than configured.
  - Because `treeHash` equals `HEAD^{tree}` after a clean commit, verifying before `git commit` also satisfies `git push` / `gh pr create` without re-running.
- **Soft Gates (`Stop` & `SubagentStop`)**: pure `command` hooks (`guard.mjs stop` and `guard.mjs subagent-stop`, inspecting `agent_transcript_path` for subagents). They use no LLM call, read the turn transcript first to exit immediately without running `git` on plain Q&A turns, and block once (`stop_hook_active` prevents loops) in these cases:
  - **Unverified code edit**: the last turn edited a non-doc file (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`), and neither `<git-dir>/evidence-guard.json` has a valid passing receipt for the current `treeHash` nor a real (non-noop, non-mock) passing shell check ran after the final code edit in the turn. (`PreToolUse` still strictly enforces `treeHash` receipts before `git commit` / `git push` / `gh pr create`.) Git runs only for turns with code edits.
  - **Unverified certainty claim**: the final answer claims legacy parity (`"khớp hệ cũ"`), bug-freeness / clean review (`"không có bug"`, `"0 findings"`), or merge readiness (`"đạt để merge"`), and any of the following holds:
    1. No real passing runtime check ran in the turn (no-op commands like `rg`/`grep`/`find`/`git diff` and file-read MCP tools are rejected, as are failed `is_error` runs).
    2. The only passing checks relied on mock/fake data (`page.route`, `route.fulfill`, `mockResolvedValue`, `msw`, or custom mock/fixture files) without explicitly labeling `"mock"` / `"dữ liệu giả"` and naming the uncovered real-world/DB variants.
  - Execution evidence and mock taint are validated directly from `turn.tools` + `tool_result` in the transcript so real passing runs do not trigger extra turns over prose formatting. Hedged sentences (`chưa kiểm chứng`, `unverified`, `may`...), negated claims, and text in quotes or code are ignored when scanning for certainty claims.

## Repo configuration (optional)

Create `.evidence-guard.json` at the repository root to enforce named checks:

```json
{
  "requiredChecks": [
    { "name": "test", "command": "npm test" },
    { "name": "parity", "command": "node scripts/side-by-side.mjs" }
  ],
  "allowWipCommit": false
}
```

- `requiredChecks`: all listed checks must pass on the target `treeHash` with matching commands.
- `allowWipCommit`: when `true`, allows `git commit -m "WIP: ..."` without verification.

## CLI usage

```bash
# Run a single check (records receipt under name "default", or matching requiredChecks name)
node scripts/guard.mjs verify -- npm test

# Run a named check
node scripts/guard.mjs verify --name parity -- node scripts/side-by-side.mjs

# Run all checks in .evidence-guard.json
node scripts/guard.mjs verify --all

# Inspect current git state, config, and receipt evaluation
node scripts/guard.mjs status
```

## Escape hatch

Set `EVIDENCE_GUARD_SKIP=1` in the host shell environment (cannot be spoofed from `Bash` tool command strings) to bypass `PreToolUse` gates when intentionally committing unverified work.

## Install & Test

```bash
claude --plugin-dir D:\claude-plugin\evidence-guard
```

Requires Node.js and `git` on `PATH`. Run the integration test suite:

```bash
node --test D:\claude-plugin\evidence-guard\scripts\guard.test.mjs
```
