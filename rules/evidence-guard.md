---
description: Requires real-run verification receipts before commit, push, or PR; blocks unverified parity, no-bug, and merge-ready claims.
alwaysApply: true
---

# Evidence Guard Rule

`evidence-guard` checks verification evidence only. It requires no other plugin, spec or approval. Finish any artifacts required by the project or other active plugins before final verification.
1. **Plain Q&A, code explanation, brainstorming, and planning (no code edited)**: Do **not** run `guard.mjs verify`, builds, or test suites just to answer a question. Explain based on the code you read (`"theo code hiện tại..."` / `"based on the code"`).
2. **Research, review, and parity checks (main session or subagents)**: You do not need to run repo-wide `guard.mjs verify` if you did not edit code, **but** any definitive conclusion of legacy parity (`"khớp hệ cũ"`), bug-freeness / clean review (`"không có bug"`, `"0 findings"`), or merge readiness (`"đạt để merge"`) must quote a real check command and concrete output (`exit code`, `HTTP status`, or `row count`), or explicitly state `"chưa kiểm chứng"` / `"unverified"` and name what was not checked.
3. **After editing code in the repository**: Run verification through the plugin runner before claiming success or running `git commit`, `git push`, or `gh pr create`:
   - With `.evidence-guard.json` configured: `node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify --all`
   - Without config: `node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify -- <your verification command>`
4. Every code edit invalidates previous receipts (`treeHash` changes). Re-run `verify` after your final edit.
   - For omp drafts, verify in the target repository. The preflight checks the worktree, not the private selection. Push or open a PR in a separate call. If `HEAD` differs from the verified tree, verify the committed tree in isolation. Never include unrelated files to match a receipt.
5. Never conclude `"khớp hệ cũ"`, `"không có bug"`, `"0 findings"`, or `"đạt để merge"` if the turn only read code/config or only ran tests with fake/mock data (`page.route`, `route.fulfill`, `mockResolvedValue`, `msw`, or self-created fixtures). When verifying with mocks, explicitly state `"mock"` / `"dữ liệu giả"` and name the uncovered real-world/DB variants. If unverified, state `"chưa kiểm chứng"` / `"unverified"`, name what was not checked, and do not commit, push, or open a PR.
