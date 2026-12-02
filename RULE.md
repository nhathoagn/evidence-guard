# Evidence Guard Rule

1. After editing code, run verification through the plugin runner before claiming it works or committing/pushing/opening a PR:
   - With `.evidence-guard.json` configured: `node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify --all`
   - Without config: `node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify -- <your verification command>`
2. Every edit invalidates previous receipts (`treeHash` changes). Re-run `verify` after your final edit.
3. Quote the exact command you ran and its real exit code/output in your final answer.
4. If you cannot run verification, state clearly what was not run and do not run `git commit`, `git push`, or `gh pr create`.
5. Even in read-only Q&A or review turns (without editing code), do not claim legacy parity, no bugs, or merge readiness from reading code/config alone—run a real check and quote the command + result, or explicitly state "chưa kiểm chứng" / "unverified" and name what was not checked.
