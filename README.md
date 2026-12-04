# evidence-guard

A purely mechanical Claude Code plugin for the **code → verify → commit/PR** workflow. Instead of matching prose phrases with regex, it binds verification results to the exact **Git tree SHA** (`treeHash`) via tamper-resistant receipts stored inside `<git-dir>/evidence-guard.json`.

## How it works

- **SessionStart (`session-start`)**: injects `RULE.md` into the session context.
- **Verify runner (`verify`)**: Claude must run real checks through `guard.mjs verify -- <cmd>` (or `--all` when `.evidence-guard.json` exists).
  - Refuses trivial no-op commands (`echo`, `true`, `pwd`, `ls`, `git status`, `git diff`, etc.).
  - Executes the command, streams output, computes the canonical Git working tree hash (`git add -A` + `git write-tree` using a temporary `GIT_INDEX_FILE`), and saves a receipt in `<git-dir>/evidence-guard.json`.
  - Editing even 1 byte afterwards changes `treeHash` and immediately makes previous receipts stale.
- **Hard Gate (`PreToolUse` on `Bash`)**:
  - Intercepts `git commit`, `git push`, `git merge`, `gh pr create`, `gh pr merge`, and direct tampering with `evidence-guard.json`.
  - Denies execution if any required check is missing, failed (`exitCode !== 0`), stale (`treeHash` mismatch), or used a different command than configured.
  - Because `treeHash` equals `HEAD^{tree}` after a clean commit, verifying before `git commit` also satisfies `git push` / `gh pr create` without re-running.
- **Soft Gate (`Stop`)**: one `command` hook (`guard.mjs stop`). It uses no LLM call, so a turn costs no extra tokens unless the hook blocks. It blocks stop once (`stop_hook_active` prevents loops) in two cases:
  - **Unverified code edit**: the last turn edited a non-doc file (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`), and the working tree has no valid passing receipt for the current `treeHash`. Git runs only for turns with such an edit.
  - **Unverified certainty claim**: the final answer claims legacy parity, bug-freeness, or merge readiness (Vietnamese or English phrases), and the turn ran no real check. A real check is a `Bash`/`PowerShell` command that is not a no-op, or an `mcp__*` tool call. Hedged sentences (`chưa kiểm chứng`, `unverified`, `may`...), negated claims, and text in quotes or code are ignored.
  - Limits: the claim check matches fixed phrases, so other wordings pass. It does not detect undisclosed mock data. It does not run for subagents, because subagents fire `SubagentStop`, not `Stop`.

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
