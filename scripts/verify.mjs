import { spawnSync } from 'node:child_process';
import { getGitState } from './fingerprint.mjs';
import { loadConfig, writeCheckReceipt } from './receipt.mjs';

const NOOP_HEADS = new Set([
    'true',
    'false',
    ':',
    'echo',
    'printf',
    'exit',
    'pwd',
    'ls',
    'dir',
    'cat',
    'type',
    'head',
    'tail',
    'rg',
    'ripgrep',
    'grep',
    'egrep',
    'fgrep',
    'find',
    'fd',
    'tree',
    'wc',
    'stat',
    'file',
    'which',
    'where',
]);

const NOOP_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'branch', 'blame', 'grep', 'rev-parse', 'ls-files']);

/**
 * Returns true if `cmd` is empty or a trivial no-op/read-only inspection command
 * that does not perform real verification.
 */
export function isNoopCommand(cmd) {
    const trimmed = String(cmd ?? '').trim();
    if (!trimmed) return true;

    const firstToken = trimmed.split(/\s+/)[0].replace(/^['"]|['"]$/g, '').toLowerCase();
    if (NOOP_HEADS.has(firstToken)) return true;

    if (firstToken === 'git') {
        const tokens = trimmed.split(/\s+/).slice(1);
        const sub = tokens.find((t) => !t.startsWith('-'))?.toLowerCase();
        if (!sub || NOOP_GIT_SUBCOMMANDS.has(sub)) return true;
    }

    return false;
}

function parseVerifyArgs(args) {
    let all = false;
    let name = null;
    let cmdTokens = [];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--') {
            cmdTokens = args.slice(i + 1);
            break;
        }
        if (arg === '--all') {
            all = true;
            continue;
        }
        if (arg === '--name') {
            if (i + 1 >= args.length) {
                return { error: 'evidence-guard verify: --name requires a value' };
            }
            name = args[++i];
            continue;
        }
        if (arg.startsWith('--name=')) {
            name = arg.slice('--name='.length);
            continue;
        }
        cmdTokens = args.slice(i);
        break;
    }

    const command =
        cmdTokens.length === 1
            ? cmdTokens[0].trim()
            : cmdTokens
                  .map((t) => (/[^\w@%+=:,./\\-]/.test(t) ? JSON.stringify(t) : t))
                  .join(' ')
                  .trim();

    return { all, name, command, error: null };
}

function executeSingleCheck({ name, command, gitState, cwd }) {
    if (isNoopCommand(command)) {
        process.stderr.write(
            `[evidence-guard] Refusing trivial/no-op command "${command}". Run a real test, build, or verification script.\n`,
        );
        return 2;
    }

    const started = Date.now();
    const res = spawnSync(command, {
        cwd: gitState.root,
        shell: true,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
    });
    const durationMs = Date.now() - started;

    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error) {
        process.stderr.write(`${res.error.message}\n`);
    }

    const exitCode = typeof res.status === 'number' ? res.status : 1;
    const afterState = getGitState(cwd) ?? gitState;
    const combined = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    const outputTail = combined.slice(-1500);

    writeCheckReceipt(afterState.gitDir, {
        name,
        command,
        treeHash: afterState.treeHash,
        head: afterState.head,
        exitCode,
        passed: exitCode === 0,
        durationMs,
        timestamp: new Date().toISOString(),
        outputTail,
    });

    const verdict = exitCode === 0 ? 'PASS' : 'FAIL';
    process.stdout.write(
        `[evidence-guard] ${verdict} name=${name} exit=${exitCode} tree=${afterState.treeHash.slice(0, 12)} duration=${durationMs}ms\n`,
    );

    return exitCode;
}

/**
 * Executes verification command(s) and records signed tree-hash receipts.
 */
export function runVerify(args, cwd = process.cwd()) {
    const parsed = parseVerifyArgs(args);
    if (parsed.error) {
        process.stderr.write(`${parsed.error}\n`);
        return 2;
    }

    const gitState = getGitState(cwd);
    if (!gitState) {
        process.stderr.write('[evidence-guard] Not inside a Git repository; cannot record receipt.\n');
        return 2;
    }

    const config = loadConfig(gitState.root);

    if (parsed.all) {
        if (config.requiredChecks.length === 0) {
            process.stderr.write(
                '[evidence-guard] --all requires .evidence-guard.json with non-empty requiredChecks.\n',
            );
            return 2;
        }
        let finalCode = 0;
        for (const check of config.requiredChecks) {
            const code = executeSingleCheck({
                name: check.name,
                command: check.command,
                gitState,
                cwd,
            });
            if (code !== 0 && finalCode === 0) finalCode = code;
        }
        return finalCode;
    }

    if (!parsed.command) {
        process.stderr.write(
            'Usage: guard.mjs verify [--name <name>] -- <command>  OR  guard.mjs verify --all\n',
        );
        return 2;
    }

    let checkName = parsed.name;
    if (!checkName) {
        const matched = config.requiredChecks.find((c) => c.command === parsed.command);
        checkName = matched ? matched.name : 'default';
    }

    return executeSingleCheck({
        name: checkName,
        command: parsed.command,
        gitState,
        cwd,
    });
}
