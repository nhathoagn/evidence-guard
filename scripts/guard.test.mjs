import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('./guard.mjs', import.meta.url));

const user = (content) => ({ type: 'user', message: { role: 'user', content } });
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const call = (name, input) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'x', name, input }] },
});
const result = () => user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]);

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

test('session-start injects updated RULE.md with resolved guard.mjs path', () => {
    const res = runGuard('session-start', {});
    assert.equal(res.exitCode, 0);
    const ctx = res.json.hookSpecificOutput.additionalContext;
    assert.doesNotMatch(ctx, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.match(ctx, /node "[^"]*\/scripts\/guard\.mjs" verify/);
    assert.match(ctx, /chưa kiểm chứng/);
});

test('pre-tool-use block message cites resolved guard.mjs path without CLAUDE_PLUGIN_ROOT', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const denied = runPreToolUse('git commit -m "x"', repo);
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.doesNotMatch(denied.hookSpecificOutput.permissionDecisionReason, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /node "[^"]*\/scripts\/guard\.mjs" verify/);
});

test('hooks.json defines SessionStart, PreToolUse, and one command Stop hook without an LLM prompt hook', () => {
    const hooksFile = fileURLToPath(new URL('../hooks/hooks.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));

    assert.equal(parsed.hooks.SessionStart[0].hooks[0].type, 'command');
    assert.equal(parsed.hooks.PreToolUse[0].matcher, 'Bash');
    assert.equal(parsed.hooks.PreToolUse[0].hooks[0].type, 'command');

    const stopHooks = parsed.hooks.Stop.flatMap((group) => group.hooks);
    assert.equal(stopHooks.length, 1);
    assert.equal(stopHooks[0].type, 'command');
    assert.match(stopHooks[0].command, /guard\.mjs" stop/);
});

test('stop blocks an unhedged certainty claim when the turn ran no real check', (t) => {
    const repo = makeTempRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const claims = [
        'Màn này giống hệ cũ.',
        'Đã review xong, không có bug.',
        'PR đạt để merge.',
        'The screen matches legacy behavior.',
        'This change is ready to merge.',
    ];
    for (const text of claims) {
        const out = runStop([user('review'), call('Read', { file_path: 'app.js' }), result(), say(text)], repo);
        assert.equal(out?.decision, 'block', text);
        assert.match(out.reason, /no real check/);
    }

    const noopShell = runStop(
        [user('review'), call('Bash', { command: 'git diff' }), result(), say('Không có bug.')],
        repo,
    );
    assert.equal(noopShell?.decision, 'block');
});

test('stop allows hedged, quoted, negated, or executed claims and plain answers', (t) => {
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
        [user('test'), call('Bash', { command: 'npm test' }), result(), say('Không có bug.')],
        repo,
    );
    assert.equal(executed, null);

    const viaMcp = runStop(
        [user('db'), call('mcp__db__query', { sql: 'select 1' }), result(), say('Giống hệ cũ.')],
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

test('stop runs git only for turns with code edits', (t) => {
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
    assert.equal(runStopTraced([user('q'), call('Read', { file_path: 'app.js' }), result(), say('ok')], qaTrace), null);
    assert.equal(fs.existsSync(qaTrace), false);

    const docTrace = path.join(traceDir, 'doc.trace');
    assert.equal(runStopTraced([user('d'), call('Write', { file_path: 'notes.md' }), result(), say('ok')], docTrace), null);
    assert.equal(fs.existsSync(docTrace), false);

    const editTrace = path.join(traceDir, 'edit.trace');
    const blocked = runStopTraced([user('e'), call('Edit', { file_path: 'app.js' }), result(), say('ok')], editTrace);
    assert.equal(blocked?.decision, 'block');
    assert.equal(fs.existsSync(editTrace), true);
});
