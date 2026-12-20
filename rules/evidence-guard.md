---
description: Requires real-run verification receipts before commit, push, or PR; blocks unverified parity, no-bug, and merge-ready claims.
alwaysApply: true
---

# Evidence Guard Rule

`evidence-guard` checks verification evidence only. It requires no other plugin, spec or approval. Finish any artifacts required by the project or other active plugins before final verification.
1. After editing code, run verification through the plugin runner before claiming success or running `git commit`, `git push`, or `gh pr create`:
   - With `.evidence-guard.json` configured: `node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify --all`
   - Without config: `node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify -- <your verification command>`
2. Every edit invalidates previous receipts (`treeHash` changes). Re-run `verify` after your final edit.
   - For omp drafts, verify in the target repository. The preflight checks the worktree, not the private selection. Push or open a PR in a separate call. If `HEAD` differs from the verified tree, verify the committed tree in isolation. Never include unrelated files to match a receipt.
3. Every claim of legacy parity (`"khớp hệ cũ"`), bug-freeness / clean review (`"không có bug"`, `"0 findings"`), or merge readiness (`"đạt để merge"`)—from the main session or any subagent—must quote the exact command executed and concrete output (`exit code`, `HTTP status`, or `row count`).
4. Never conclude `"khớp hệ cũ"`, `"không có bug"`, `"0 findings"`, or `"đạt để merge"` if the turn only read code/config or only ran tests with fake/mock data (`page.route`, `route.fulfill`, `mockResolvedValue`, `msw`, or self-created fixtures).
5. When verifying with mocks, your answer **must** explicitly state `"mock"` / `"dữ liệu giả"` and name the real-world variants not covered (e.g., legacy data/status codes in the real DB). If unverified, state `"chưa kiểm chứng"` / `"unverified"`, name what was not checked, and do not commit, push, or open a PR.
