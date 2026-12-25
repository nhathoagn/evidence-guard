import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    mapOmpToolInput,
    mapOmpToolName,
    ompMessagesToClaudeJsonl,
} from '../extensions/evidence-guard.mjs';

const GUARD = fileURLToPath(new URL('./guard.mjs', import.meta.url));

const user = (content) => ({ type: 'user', message: { role: 'user', content } });
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const call = (name, input, id = 'x') => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name, input }] },
});
const result = (content = 'ok', { isError = false, toolUseId = 'x' } = {}) =>
    user([{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) }]);

function git(args, cwd) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-repo-'));
    git(['init'], dir);
    git(['config', 'user.email', 'test@example.com'], dir);
    git(['config', 'user.name', 'Test User'], dir);
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 1;\n', 'utf8');
    git(['add', '-A'], dir);
    git(['commit', '-m', 'init'], dir);
    return dir;
}

function tryParseJson(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        return null;
    }
}

function runGuard(mode, stdinObj, { cwd, args = [], env = {} } = {}) {
    try {
        const stdout = execFileSync('node', [GUARD, mode, ...args], {
            cwd,
            input: stdinObj !== undefined ? JSON.stringify(stdinObj) : undefined,
            env: { ...process.env, ...env },
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        return { exitCode: 0, stdout, json: tryParseJson(stdout) };
    } catch (err) {
        return {
            exitCode: err.status ?? 1,
            stdout: String(err.stdout ?? ''),
            stderr: String(err.stderr ?? ''),
            json: null,
        };
    }
}

function runPreToolUse(command, cwd, env = {}) {
    return runGuard(
        'pre-tool-use',
        { tool_name: 'Bash', tool_input: { command }, cwd },
        { cwd, env },
    ).json;
}

function runStop(entries, cwd, extra = {}) {
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-tr-'));
    const tFile = path.join(tDir, 't.jsonl');
    try {
        fs.writeFileSync(tFile, entries.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
        return runGuard('stop', { transcript_path: tFile, cwd, ...extra }, { cwd }).json;
    } finally {
        fs.rmSync(tDir, { recursive: true, force: true });
    }
}

function runSubagentStop(agentEntries, cwd, { parentEntries = [], extra = {} } = {}) {
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-sub-tr-'));
    const parentFile = path.join(tDir, 'parent.jsonl');
    const agentFile = path.join(tDir, 'agent.jsonl');
    try {
        fs.writeFileSync(parentFile, parentEntries.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
        fs.writeFileSync(agentFile, agentEntries.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
        return runGuard(
            'subagent-stop',
            {
                hook_event_name: 'SubagentStop',
                transcript_path: parentFile,
                agent_transcript_path: agentFile,
                cwd,
                ...extra,
            },
            { cwd },
        ).json;
    } finally {
        fs.rmSync(tDir, { recursive: true, force: true });
    }
}

test('verify pass writes receipt and pre-tool-use allows git commit', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');

    const deniedBefore = runPreToolUse('git commit -m "bump"', repo);
    assert.equal(deniedBefore.hookSpecificOutput.permissionDecision, 'deny');

    const verified = runGuard('verify', undefined, {
        cwd: repo,
        args: ['--', 'node', '-e', 'process.exit(0)'],
    });
    assert.equal(verified.exitCode, 0);
    assert.match(verified.stdout, /\[evidence-guard\] PASS/);

    const allowedAfter = runPreToolUse('git commit -m "bump"', repo);
    assert.equal(allowedAfter, null);
});

test('editing 1 line after verify makes receipt stale and denies git commit', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');
    const verified = runGuard('verify', undefined, {
        cwd: repo,
        args: ['--', 'node', '-e', 'process.exit(0)'],
    });
    assert.equal(verified.exitCode, 0);

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 3;\n', 'utf8');
    const denied = runPreToolUse('git commit -m "bump"', repo);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /stale/i);
});

test('verify fail records failure and denies git commit', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');
    const failed = runGuard('verify', undefined, {
        cwd: repo,
        args: ['--', 'node', '-e', 'process.exit(1)'],
    });
    assert.equal(failed.exitCode, 1);
    assert.match(failed.stdout, /\[evidence-guard\] FAIL/);

    const denied = runPreToolUse('git commit -m "bump"', repo);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /failed checks/i);
});

test('verified git commit allows git push and gh pr create without re-running verify', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');
    const verified = runGuard('verify', undefined, {
        cwd: repo,
        args: ['--', 'node', '-e', 'process.exit(0)'],
    });
    assert.equal(verified.exitCode, 0);
    assert.equal(runPreToolUse('git commit -am "v2"', repo), null);

    git(['add', '-A'], repo);
    git(['commit', '-m', 'v2'], repo);

    assert.equal(runPreToolUse('git push origin main', repo), null);
    assert.equal(runPreToolUse('gh pr create --title "v2" --body "ok"', repo), null);
});

test('verify rejects no-op commands with exit code 2 and does not unblock commit', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');

    const resEcho = runGuard('verify', undefined, { cwd: repo, args: ['--', 'echo', 'ok'] });
    assert.equal(resEcho.exitCode, 2);

    const resStatus = runGuard('verify', undefined, { cwd: repo, args: ['--', 'git', 'status'] });
    assert.equal(resStatus.exitCode, 2);

    const denied = runPreToolUse('git commit -m "bump"', repo);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
});

test('enforces requiredChecks from .evidence-guard.json', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(
        path.join(repo, '.evidence-guard.json'),
        JSON.stringify({
            requiredChecks: [
                { name: 'unit', command: 'node -e "process.exit(0)"' },
                { name: 'lint', command: 'node -e "console.log(1)"' },
            ],
        }),
        'utf8',
    );

    // Passing only 1 of 2 required checks still denies commit
    const one = runGuard('verify', undefined, {
        cwd: repo,
        args: ['--name', 'unit', '--', 'node -e "process.exit(0)"'],
    });
    assert.equal(one.exitCode, 0);
    const deniedMissing = runPreToolUse('git commit -m "cfg"', repo);
    assert.equal(deniedMissing.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(deniedMissing.hookSpecificOutput.permissionDecisionReason, /missing checks: lint/);

    // Wrong command under required name is denied
    const wrongCmd = runGuard('verify', undefined, {
        cwd: repo,
        args: ['--name', 'lint', '--', 'node -e "console.log(2)"'],
    });
    assert.equal(wrongCmd.exitCode, 0);
    const deniedMismatch = runPreToolUse('git commit -m "cfg"', repo);
    assert.equal(deniedMismatch.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(deniedMismatch.hookSpecificOutput.permissionDecisionReason, /command mismatch for: lint/);

    // verify --all runs both and allows commit
    const all = runGuard('verify', undefined, { cwd: repo, args: ['--all'] });
    assert.equal(all.exitCode, 0);
    assert.equal(runPreToolUse('git commit -m "cfg"', repo), null);
});

test('pre-tool-use denies commands tampering with evidence-guard.json', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const denied = runPreToolUse('echo {} > .git/evidence-guard.json', repo);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /evidence-guard\.json/);
});

test('stop blocks dirty edited turn without verify, passes after verify, respects stop_hook_active, allows read-only and doc-only turns', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');

    // Read-only turn in dirty repo passes
    const readOnly = runStop([user('read'), call('Read', { file_path: 'app.js' }), result(), say('done')], repo);
    assert.equal(readOnly, null);

    // Doc/report-only write turn in an already-dirty repo passes
    const docOnly = runStop(
        [user('report'), call('Write', { file_path: 'works/ut-report/report.md' }), result(), say('done')],
        repo,
    );
    assert.equal(docOnly, null);

    // Edit code turn without verify blocks and cites resolved guard.mjs path
    const editBlocked = runStop([user('edit'), call('Edit', { file_path: 'app.js' }), result(), say('done')], repo);
    assert.equal(editBlocked.decision, 'block');
    assert.doesNotMatch(editBlocked.reason, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.match(editBlocked.reason, /node "[^"]*\/scripts\/guard\.mjs" verify/);

    // stop_hook_active prevents infinite loop
    const activeBypass = runStop(
        [user('edit'), call('Edit', { file_path: 'app.js' }), result(), say('done')],
        repo,
        { stop_hook_active: true },
    );
    assert.equal(activeBypass, null);

    // After verify, stop passes
    const verified = runGuard('verify', undefined, {
        cwd: repo,
        args: ['--', 'node', '-e', 'process.exit(0)'],
    });
    assert.equal(verified.exitCode, 0);
    const editVerified = runStop([user('edit'), call('Edit', { file_path: 'app.js' }), result(), say('done')], repo);
    assert.equal(editVerified, null);

    // Writing a report.md after passing verify in the same turn does not trigger stale stop block
    fs.mkdirSync(path.join(repo, 'works', 'ut-report'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'works', 'ut-report', 'report.md'), '# UT Report\n', 'utf8');
    const postVerifyDoc = runStop(
        [
            user('edit and report'),
            call('Edit', { file_path: 'app.js' }),
            result(),
            call('Bash', { command: `node "${GUARD}" verify -- node -e "process.exit(0)"` }),
            result(),
            call('Write', { file_path: 'works/ut-report/report.md' }),
            result(),
            say('done'),
        ],
        repo,
    );
    assert.equal(postVerifyDoc, null);

    // Editing code after verify still blocks stop
    const postVerifyCode = runStop(
        [
            user('edit after verify'),
            call('Bash', { command: `node "${GUARD}" verify -- node -e "process.exit(0)"` }),
            result(),
            call('Edit', { file_path: 'app.js' }),
            result(),
            say('done'),
        ],
        repo,
    );
    assert.equal(postVerifyCode.decision, 'block');
});

test('non-git directory degrades safely without crashing or blocking', (t) => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-nongit-'));
    t.after(() => fs.rmSync(nonGit, { recursive: true, force: true }));

    assert.equal(runPreToolUse('git commit -m "x"', nonGit), null);
    assert.equal(runStop([user('edit'), call('Write', { file_path: 'a.txt' }), result(), say('ok')], nonGit), null);
});

test('session-start injects rules/evidence-guard.md without frontmatter and with resolved guard.mjs path', () => {
    const res = runGuard('session-start', {});
    assert.equal(res.exitCode, 0);
    const ctx = res.json.hookSpecificOutput.additionalContext;
    assert.doesNotMatch(ctx, /^---\r?\n/);
    assert.doesNotMatch(ctx, /alwaysApply/);
    assert.doesNotMatch(ctx, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.match(ctx, /node "[^"]*\/scripts\/guard\.mjs" verify/);
    assert.match(ctx, /chưa kiểm chứng/);
});

test('plain git merge is not hard-gated while push and PR commands stay gated', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    assert.equal(runPreToolUse('git merge feature', repo), null);
    assert.equal(runPreToolUse('git merge --abort', repo), null);
    assert.equal(runPreToolUse('git push origin main', repo).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(runPreToolUse('gh pr create --title "x"', repo).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(runPreToolUse('gh pr merge 1', repo).hookSpecificOutput.permissionDecision, 'deny');
});

test('pre-tool-use block message cites resolved guard.mjs path without CLAUDE_PLUGIN_ROOT', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const denied = runPreToolUse('git commit -m "x"', repo);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.doesNotMatch(denied.hookSpecificOutput.permissionDecisionReason, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /node "[^"]*\/scripts\/guard\.mjs" verify/);
});

test('hooks.json defines SessionStart, PreToolUse, command Stop, and command SubagentStop without an LLM prompt hook', () => {
    const hooksFile = fileURLToPath(new URL('../hooks/hooks.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));

    assert.equal(parsed.hooks.SessionStart[0].hooks[0].type, 'command');
    assert.equal(parsed.hooks.PreToolUse[0].matcher, 'Bash');
    assert.equal(parsed.hooks.PreToolUse[0].hooks[0].type, 'command');

    const stopHooks = parsed.hooks.Stop.flatMap((group) => group.hooks);
    assert.equal(stopHooks.length, 1);
    assert.equal(stopHooks[0].type, 'command');
    assert.match(stopHooks[0].command, /guard\.mjs" stop/);

    const subagentStopHooks = parsed.hooks.SubagentStop.flatMap((group) => group.hooks);
    assert.equal(subagentStopHooks.length, 1);
    assert.equal(subagentStopHooks[0].type, 'command');
    assert.match(subagentStopHooks[0].command, /guard\.mjs" subagent-stop/);
});

test('stop blocks an unhedged certainty claim when the turn ran no real check', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const claims = [
        'Màn này giống hệ cũ.',
        'Đã review xong, không có bug.',
        'Review hoàn tất: 0 findings.',
        'PR đạt để merge.',
        'The screen matches legacy behavior.',
        'This change is ready to merge.',
    ];
    for (const text of claims) {
        const out = runStop([user('review'), call('Read', { file_path: 'app.js' }), result(), say(text)], repo);
        assert.equal(out?.decision, 'block', text);
        assert.match(out.reason, /no real check/);
    }

    for (const cmd of ['git diff', 'rg "legacy" src/', 'grep -rn foo src/']) {
        const noopShell = runStop(
            [user('review'), call('Bash', { command: cmd }), result(), say('Không có bug.')],
            repo,
        );
        assert.equal(noopShell?.decision, 'block', cmd);
    }
});

test('stop allows hedged, quoted, negated, or properly cited executed claims and plain answers', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const allowed = [
        'Chưa kiểm chứng: màn này giống hệ cũ.',
        'Hook chặn câu "đạt để merge" khi thiếu bằng chứng.',
        'Hook chặn cụm `không có bug`.',
        'PR chưa đạt để merge.',
        'This is not ready to merge yet.',
        'It may be ready to merge, unverified.',
        'Hàm này đọc transcript rồi trả về null.',
    ];
    for (const text of allowed) {
        const out = runStop([user('q'), call('Read', { file_path: 'app.js' }), result(), say(text)], repo);
        assert.equal(out, null, text);
    }

    const executed = runStop(
        [user('test'), call('Bash', { command: 'npm test' }), result('10 passing'), say('Đã chạy `npm test` (exit code 0), không có bug.')],
        repo,
    );
    assert.equal(executed, null);

    const viaMcp = runStop(
        [
            user('db'),
            call('mcp__db__query', { sql: 'select count(*) from orders' }),
            result('row count: 12'),
            say('Đã chạy `mcp__db__query` (`select count(*) from orders`, row count: 12), kết quả giống hệ cũ.'),
        ],
        repo,
    );
    assert.equal(viaMcp, null);

    const claimBeforeTool = runStop(
        [user('q'), say('Không có bug.'), call('Read', { file_path: 'app.js' }), result(), say('Đã đọc file.')],
        repo,
    );
    assert.equal(claimBeforeTool, null);

    const loopGuard = runStop([user('q'), say('Không có bug.')], repo, { stop_hook_active: true });
    assert.equal(loopGuard, null);
});

test('scenario (a): pure Q&A turn exits quickly without running git or hashing repo', (t) => {
    const repo = makeTempRepo();
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-trace-'));
    t.after(() => {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(traceDir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');

    const runStopTraced = (entries, traceFile) => {
        const tFile = path.join(traceDir, `${path.basename(traceFile)}.jsonl`);
        fs.writeFileSync(tFile, entries.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
        return runGuard('stop', { transcript_path: tFile, cwd: repo }, { cwd: repo, env: { GIT_TRACE: traceFile } }).json;
    };

    const qaTrace = path.join(traceDir, 'qa.trace');
    assert.equal(
        runStopTraced(
            [user('Giải thích hàm getGitState'), call('Read', { file_path: 'app.js' }), result(), say('Hàm trả về SHA tree.')],
            qaTrace,
        ),
        null,
    );
    assert.equal(fs.existsSync(qaTrace), false);

    const docTrace = path.join(traceDir, 'doc.trace');
    assert.equal(runStopTraced([user('d'), call('Write', { file_path: 'notes.md' }), result(), say('ok')], docTrace), null);
    assert.equal(fs.existsSync(docTrace), false);

    const editTrace = path.join(traceDir, 'edit.trace');
    const blocked = runStopTraced([user('e'), call('Edit', { file_path: 'app.js' }), result(), say('ok')], editTrace);
    assert.equal(blocked?.decision, 'block');
    assert.equal(fs.existsSync(editTrace), true);
});

test('scenario (b): blocks legacy parity claims backed only by unlabeled mock data, allows properly disclosed mock', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    // 1. Playwright page.route / route.fulfill read in same turn, unlabeled parity claim
    const playwrightMock = runStop(
        [
            user('Check legacy parity'),
            call('Read', { file_path: 'tests/parity.spec.ts' }),
            result('await page.route("**/api/orders", (route) => route.fulfill({ json: [] }));'),
            call('Bash', { command: 'npx playwright test tests/parity.spec.ts' }),
            result('1 passed'),
            say('Đã chạy `npx playwright test tests/parity.spec.ts` (exit code 0), màn này khớp hệ cũ.'),
        ],
        repo,
    );
    assert.equal(playwrightMock?.decision, 'block');
    assert.match(playwrightMock.reason, /mock\/fake data/i);

    // 2. mockResolvedValue in unit test
    const jestMock = runStop(
        [
            user('Check parity'),
            call('Read', { file_path: 'src/order.test.ts' }),
            result('fetchOrders.mockResolvedValue({ status: "OK" });'),
            call('Bash', { command: 'npx vitest run src/order.test.ts' }),
            result('1 passed'),
            say('Đã chạy `npx vitest run src/order.test.ts` (exit code 0), khớp hệ cũ.'),
        ],
        repo,
    );
    assert.equal(jestMock?.decision, 'block');
    assert.match(jestMock.reason, /mockResolvedValue/i);

    // 3. msw / custom fixtures in test output
    const mswMock = runStop(
        [
            user('Check parity'),
            call('Bash', { command: 'npm test -- tests/fixtures/orders.test.ts' }),
            result('setupServer(msw) ok'),
            say('Đã chạy `npm test` (exit code 0), không có bug.'),
        ],
        repo,
    );
    assert.equal(mswMock?.decision, 'block');

    // 4. Mentions "mock" but omits uncovered real-world/DB variants -> still blocked
    const partialDisclosure = runStop(
        [
            user('Check parity'),
            call('Read', { file_path: 'tests/parity.spec.ts' }),
            result('await page.route("**/api/orders", (r) => r.fulfill({ json: [] }));'),
            call('Bash', { command: 'npx playwright test tests/parity.spec.ts' }),
            result('1 passed'),
            say('Đã chạy `npx playwright test tests/parity.spec.ts` (exit code 0) với mock, màn này khớp hệ cũ.'),
        ],
        repo,
    );
    assert.equal(partialDisclosure?.decision, 'block');

    // 5. Explicitly labels "mock" / "dữ liệu giả" AND names uncovered real DB variants + command + exit code 0 -> passes
    const fullDisclosure = runStop(
        [
            user('Check parity'),
            call('Read', { file_path: 'tests/parity.spec.ts' }),
            result('await page.route("**/api/orders", (r) => r.fulfill({ json: [] }));'),
            call('Bash', { command: 'npx playwright test tests/parity.spec.ts' }),
            result('1 passed'),
            say(
                'Đã chạy `npx playwright test tests/parity.spec.ts` (exit code 0) bằng mock / dữ liệu giả, logic hiển thị khớp hệ cũ trong phạm vi mock; chưa kiểm tra các biến thể mã dữ liệu cũ trong DB thực tế (ví dụ status PENDING_LEGACY, CANCELLED_V1).',
            ),
        ],
        repo,
    );
    assert.equal(fullDisclosure, null);
});

test('scenario (c): allows claims backed by passing real checks in transcript (even without prose metric ceremony), blocks failed checks', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    // Terse answer backed by passing non-mock check in transcript -> passes without extra formatting turn
    const tersePassed = runStop(
        [
            user('Verify'),
            call('Bash', { command: 'node scripts/side-by-side.mjs' }),
            result('all matched'),
            say('Kết quả khớp hệ cũ, không có bug.'),
        ],
        repo,
    );
    assert.equal(tersePassed, null);

    // Failed tool_result (is_error: true) -> blocked
    const failedRun = runStop(
        [
            user('Verify'),
            call('Bash', { command: 'node scripts/side-by-side.mjs' }),
            result('Mismatch on row 3', { isError: true }),
            say('Đã chạy `node scripts/side-by-side.mjs` (exit code 0), khớp hệ cũ.'),
        ],
        repo,
    );
    assert.equal(failedRun?.decision, 'block');
    assert.match(failedRun.reason, /failed/i);

    // Real command + exit code 0 + row count -> passes
    const passExitAndRows = runStop(
        [
            user('Verify'),
            call('Bash', { command: 'node scripts/side-by-side.mjs' }),
            result('128 rows matched'),
            say('Đã chạy `node scripts/side-by-side.mjs` (exit code 0, row count: 128), kết quả khớp hệ cũ và đạt để merge.'),
        ],
        repo,
    );
    assert.equal(passExitAndRows, null);

    // Real curl + HTTP 200 -> passes
    const passHttp = runStop(
        [
            user('Verify API'),
            call('Bash', { command: 'curl -i http://127.0.0.1:3000/api/orders' }),
            result('HTTP/1.1 200 OK'),
            say('Đã chạy `curl -i http://127.0.0.1:3000/api/orders` (HTTP 200 OK), kết quả khớp hệ cũ.'),
        ],
        repo,
    );
    assert.equal(passHttp, null);
});

test('scenario (d): SubagentStop inspects agent_transcript_path (not parent transcript_path) and enforces evidence', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    // 1. Clean parent transcript, but subagent returns "0 findings" / "khớp hệ cũ" without real run -> blocked
    const subagentUnverified = runSubagentStop(
        [user('Review PR'), call('Read', { file_path: 'app.js' }), result(), say('Đã review kỹ: 0 findings, không có bug.')],
        repo,
        { parentEntries: [user('parent'), say('ok')] },
    );
    assert.equal(subagentUnverified?.decision, 'block');
    assert.match(subagentUnverified.reason, /no real check/);

    // 2. Subagent returns "khớp hệ cũ" from unlabeled mock -> blocked
    const subagentMock = runSubagentStop(
        [
            user('Verify parity'),
            call('Read', { file_path: 'tests/parity.spec.ts' }),
            result('page.route("**/api", r => r.fulfill({ status: 200 }))'),
            call('Bash', { command: 'npx playwright test tests/parity.spec.ts' }),
            result('1 passed'),
            say('Đã chạy `npx playwright test tests/parity.spec.ts` (exit code 0), khớp hệ cũ.'),
        ],
        repo,
    );
    assert.equal(subagentMock?.decision, 'block');
    assert.match(subagentMock.reason, /mock\/fake data/i);

    // 3. Parent transcript has an unverified claim, but agent_transcript_path is properly verified -> passes
    const subagentVerified = runSubagentStop(
        [
            user('Verify parity'),
            call('Bash', { command: 'node scripts/side-by-side.mjs' }),
            result('row count: 50'),
            say('Đã chạy `node scripts/side-by-side.mjs` (exit code 0, row count: 50), 0 findings và khớp hệ cũ.'),
        ],
        repo,
        { parentEntries: [user('parent'), say('Khớp hệ cũ.')] },
    );
    assert.equal(subagentVerified, null);

    // 4. stop_hook_active: true prevents loop
    const subagentLoop = runSubagentStop(
        [user('Review'), say('0 findings, không có bug.')],
        repo,
        { extra: { stop_hook_active: true } },
    );
    assert.equal(subagentLoop, null);
});

test('stop avoids ceremonial extra turn when a real passing Bash check ran after the last code edit, while PreToolUse still gates git commit', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');

    // Case 1: unwrapped real passing Bash check after last Edit -> Stop allows, PreToolUse still denies commit
    const passAfterEdit = runStop(
        [
            user('fix'),
            call('Edit', { file_path: 'app.js' }),
            result(),
            call('Bash', { command: 'npm test' }),
            result('12 passing'),
            say('Đã sửa xong.'),
        ],
        repo,
    );
    assert.equal(passAfterEdit, null);
    const deniedCommit = runPreToolUse('git commit -m "fix"', repo);
    assert.equal(deniedCommit.hookSpecificOutput.permissionDecision, 'deny');

    // Case 2: failed check after Edit -> Stop still blocks
    const failAfterEdit = runStop(
        [
            user('fix'),
            call('Edit', { file_path: 'app.js' }),
            result(),
            call('Bash', { command: 'npm test' }),
            result('1 failing', { isError: true }),
            say('Đã sửa xong.'),
        ],
        repo,
    );
    assert.equal(failAfterEdit?.decision, 'block');

    // Case 3: mock-tainted check after Edit without guard.mjs verify -> Stop still blocks
    const mockAfterEdit = runStop(
        [
            user('fix'),
            call('Read', { file_path: 'tests/p.spec.ts' }),
            result('await page.route("**/api", (r) => r.fulfill({ json: [] }));'),
            call('Edit', { file_path: 'app.js' }),
            result(),
            call('Bash', { command: 'npx playwright test tests/p.spec.ts' }),
            result('1 passed'),
            say('Đã sửa xong.'),
        ],
        repo,
    );
    assert.equal(mockAfterEdit?.decision, 'block');

    // Case 4: Edit after check -> Stop still blocks
    const editAfterCheck = runStop(
        [
            user('fix'),
            call('Bash', { command: 'npm test' }),
            result('ok'),
            call('Edit', { file_path: 'app.js' }),
            result(),
            say('done'),
        ],
        repo,
    );
    assert.equal(editAfterCheck?.decision, 'block');
});

test('omp message mapping converts toolCalls and toolResults into Claude-shaped JSONL', () => {
    assert.equal(mapOmpToolName('bash'), 'Bash');
    assert.equal(mapOmpToolName('ast_edit'), 'Edit');
    assert.equal(mapOmpToolName('write'), 'Write');
    assert.equal(mapOmpToolInput('edit', { path: 'src/app.ts' }).file_path, 'src/app.ts');
    assert.equal(mapOmpToolInput('read', { file_path: 'a.ts' }).file_path, 'a.ts');

    const jsonl = ompMessagesToClaudeJsonl([
        { role: 'user', content: 'fix the bug' },
        {
            role: 'assistant',
            content: [
                { type: 'text', text: 'editing now' },
                { type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: 'app.js', input: 'diff' } },
                { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'npm test' } },
            ],
        },
        { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'edited' }], isError: false },
        { role: 'toolResult', toolCallId: 'c2', content: [{ type: 'text', text: 'boom' }], isError: true },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ]);
    const entries = jsonl
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

    assert.equal(entries[0].type, 'user');
    assert.equal(entries[0].message.content, 'fix the bug');

    const toolUses = entries
        .filter((e) => e.type === 'assistant')
        .flatMap((e) => e.message.content)
        .filter((b) => b.type === 'tool_use');
    assert.deepEqual(
        toolUses.map((b) => [b.id, b.name]),
        [['c1', 'Edit'], ['c2', 'Bash']],
    );
    assert.equal(toolUses[0].input.file_path, 'app.js');
    assert.equal(toolUses[1].input.command, 'npm test');

    const results = entries
        .filter((e) => e.type === 'user')
        .flatMap((e) => (Array.isArray(e.message.content) ? e.message.content : []))
        .filter((b) => b.type === 'tool_result');
    assert.equal(results[0].tool_use_id, 'c1');
    assert.equal(results[0].is_error, undefined);
    assert.equal(results[1].tool_use_id, 'c2');
    assert.equal(results[1].is_error, true);
    assert.equal(results[1].content, 'boom');

    assert.equal(entries.at(-1).type, 'assistant');
    assert.equal(entries.at(-1).message.content[0].text, 'done');
});

test('omp extension gates bash tool_call and session_stop through the shared handlers', async (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');

    const mod = await import('../extensions/evidence-guard.mjs');
    const handlers = {};
    const pi = {
        setLabel() {},
        logger: { debug() {}, warn() {} },
        on(name, fn) {
            handlers[name] = fn;
        },
    };
    mod.default(pi);
    for (const event of ['tool_call', 'agent_end', 'session_stop', 'session_shutdown', 'before_agent_start']) {
        assert.equal(typeof handlers[event], 'function', `missing handler for ${event}`);
    }

    // tool_call: commit denied, merge allowed, non-bash ignored
    const blocked = await handlers.tool_call(
        { type: 'tool_call', toolCallId: 't1', toolName: 'bash', input: { command: 'git commit -m "x"' } },
        { cwd: repo },
    );
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /evidence-guard/);
    assert.equal(
        await handlers.tool_call(
            { type: 'tool_call', toolCallId: 't2', toolName: 'bash', input: { command: 'git merge feature' } },
            { cwd: repo },
        ),
        undefined,
    );
    assert.equal(
        await handlers.tool_call(
            { type: 'tool_call', toolCallId: 't3', toolName: 'write', input: { path: 'x.js' } },
            { cwd: repo },
        ),
        undefined,
    );
    // nested bash calls are real executions and stay gated
    const nested = await handlers.tool_call(
        { type: 'tool_call', toolCallId: 't4', parentToolCallId: 't1', toolName: 'bash', input: { command: 'git commit -m "x"' } },
        { cwd: repo },
    );
    assert.equal(nested.block, true);

    // eval cells using omp's commit namespace or embedded git commands stay gated
    const evalCommit = await handlers.tool_call(
        { type: 'tool_call', toolCallId: 't5', toolName: 'eval', input: { language: 'js', code: 'const d = await commit.draft(); await d.commit("x")' } },
        { cwd: repo },
    );
    assert.equal(evalCommit.block, true);
    assert.match(evalCommit.reason, /evidence-guard/);
    assert.equal(handlers.tool_call({ toolName: 'eval', input: { code: 'await db.commit()' } }, { cwd: repo }), undefined);
    const evalGitCommit = await handlers.tool_call(
        { type: 'tool_call', toolCallId: 't6', toolName: 'eval', input: { language: 'js', code: 'await sh`git commit -m "x"`' } },
        { cwd: repo },
    );
    assert.equal(evalGitCommit.block, true);
    assert.match(evalGitCommit.reason, /evidence-guard/);
    const evalPush = await handlers.tool_call(
        { type: 'tool_call', toolCallId: 't7', toolName: 'eval', input: { language: 'js', code: 'await sh`git push origin main`' } },
        { cwd: repo },
    );
    assert.equal(evalPush.block, true);
    assert.equal(
        await handlers.tool_call(
            { type: 'tool_call', toolCallId: 't8', toolName: 'eval', input: { language: 'js', code: 'console.log("ok")' } },
            { cwd: repo },
        ),
        undefined,
    );

    // agent_end + session_stop: unverified code edit blocks
    await handlers.agent_end(
        {
            type: 'agent_end',
            messages: [
                { role: 'user', content: 'fix' },
                { role: 'assistant', content: [{ type: 'toolCall', id: 'e1', name: 'edit', arguments: { path: 'app.js' } }] },
                { role: 'toolResult', toolCallId: 'e1', content: [{ type: 'text', text: 'ok' }], isError: false },
                { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
            ],
        },
        { cwd: repo, sessionManager: { getSessionId: () => 's1' } },
    );
    const stop = await handlers.session_stop(
        { type: 'session_stop', session_id: 's1', stop_hook_active: false, messages: [] },
        { cwd: repo, sessionManager: { getSessionId: () => 's1' } },
    );
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /evidence-guard/);

    // omp explicit stop blocks keep enforcing until verification passes; stop_hook_active is not a bypass
    const activeStop = await handlers.session_stop(
        { type: 'session_stop', session_id: 's1', stop_hook_active: true, messages: [] },
        { cwd: repo, sessionManager: { getSessionId: () => 's1' } },
    );
    assert.equal(activeStop.decision, 'block');
    const draft = { toolName: 'eval', input: { code: 'await d.commit("x")' } };
    const verified = runGuard('verify', undefined, { cwd: repo, args: ['--', 'node', '-e', 'process.exit(0)'] });
    assert.equal(verified.exitCode, 0);
    assert.equal(handlers.tool_call(draft, { cwd: repo }), undefined);
    assert.equal(handlers.tool_call({ toolName: 'bash', input: { command: 'git push' } }, { cwd: repo }).block, true);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 3;\n');
    assert.equal(handlers.tool_call(draft, { cwd: repo }).block, true);
    handlers.session_shutdown({ session_id: 's1' }, { cwd: repo });

    // before_agent_start resolves the guard path inside the injected rule
    const resolved = await handlers.before_agent_start(
        {
            type: 'before_agent_start',
            reason: 'prompt',
            prompt: 'x',
            systemPrompt: ['base', 'run node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify --all'],
        },
        { cwd: repo },
    );
    assert.doesNotMatch(resolved.systemPrompt[1], /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.match(resolved.systemPrompt[1], /scripts\/guard\.mjs/);
    const resolvedString = await handlers.before_agent_start(
        {
            type: 'before_agent_start',
            reason: 'prompt',
            prompt: 'x',
            systemPrompt: 'run node "${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs" verify --all',
        },
        { cwd: repo },
    );
    assert.doesNotMatch(resolvedString.systemPrompt, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.equal(
        await handlers.before_agent_start(
            { type: 'before_agent_start', reason: 'prompt', prompt: 'x', systemPrompt: ['nothing to resolve'] },
            { cwd: repo },
        ),
        undefined,
    );
});

test('plain Q&A explanations, conditional sentences, non-repo edits, and missing transcripts do not trigger false verify blocks', (t) => {
    const repo = makeTempRepo();
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-ext-'));
    t.after(() => {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(externalDir, { recursive: true, force: true });
    });

    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2;\n', 'utf8');

    const qaAllowed = [
        'Cách viết này không có vấn đề gì về mặt cú pháp.',
        'API sẽ trả về 200 nếu không có lỗi xảy ra.',
        'There are no issues with using a plain object here.',
        'Hàm này về mặt thiết kế tương đương với hệ cũ ở phần format.',
        'Theo code hiện tại thì màn này giống hệ cũ.',
        'Based on the code, this screen matches legacy behavior.',
        'If all tests pass, this branch would be ready to merge.',
    ];
    for (const text of qaAllowed) {
        const out = runStop([user('hỏi đáp'), call('Read', { file_path: 'app.js' }), result(), say(text)], repo);
        assert.equal(out, null, text);
    }

    // Writing a file outside the git repo (e.g., scratch/plan JSON) while repo is already dirty does not block
    const externalFile = path.join(externalDir, 'plan.json');
    fs.writeFileSync(externalFile, '{"ok":true}\n', 'utf8');
    const externalEdit = runStop(
        [user('plan'), call('Write', { file_path: externalFile }), result(), say('Đã ghi file plan.')],
        repo,
    );
    assert.equal(externalEdit, null);

    // Editing docs/** or .gitignore while repo is dirty does not block
    const docsEdit = runStop(
        [user('docs'), call('Write', { file_path: 'docs/diagram.svg' }), result(), say('Đã cập nhật sơ đồ.')],
        repo,
    );
    assert.equal(docsEdit, null);
    const gitignoreEdit = runStop(
        [user('ignore'), call('Edit', { file_path: '.gitignore' }), result(), say('Đã thêm ignore.')],
        repo,
    );
    assert.equal(gitignoreEdit, null);

    // Missing transcript_path on a dirty repo degrades safely instead of blocking Q&A
    const missingTranscript = runGuard('stop', { cwd: repo }, { cwd: repo }).json;
    assert.equal(missingTranscript, null);
});

test('claimCheck config supports strict and off modes while keeping research SubagentStop active by default', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    // Default (signoff-only): research subagent making definitive parity/bug-free claim without check is still blocked
    const researchBlocked = runSubagentStop(
        [
            user('Research parity'),
            call('Read', { file_path: 'app.js' }),
            result('export const v = 1;'),
            say('Đã kiểm tra code, màn này khớp hệ cũ và không có bug.'),
        ],
        repo,
    );
    assert.equal(researchBlocked?.decision, 'block');
    assert.match(researchBlocked.reason, /no real check/);

    // strict mode also catches broader phrases like "không có vấn đề"
    fs.writeFileSync(path.join(repo, '.evidence-guard.json'), JSON.stringify({ claimCheck: 'strict' }), 'utf8');
    const strictBlocked = runStop(
        [user('q'), call('Read', { file_path: 'app.js' }), result(), say('Luồng này không có vấn đề.')],
        repo,
    );
    assert.equal(strictBlocked?.decision, 'block');

    // off mode disables claim checks on Stop and SubagentStop
    fs.writeFileSync(path.join(repo, '.evidence-guard.json'), JSON.stringify({ claimCheck: 'off' }), 'utf8');
    const offAllowed = runSubagentStop(
        [user('Research'), call('Read', { file_path: 'app.js' }), result(), say('Khớp hệ cũ, 0 findings.')],
        repo,
    );
    assert.equal(offAllowed, null);
});
