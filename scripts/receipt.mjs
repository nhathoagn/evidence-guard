import fs from 'node:fs';
import path from 'node:path';

export const RECEIPT_FILENAME = 'evidence-guard.json';
export const CONFIG_FILENAME = '.evidence-guard.json';

const VALID_CLAIM_CHECK_MODES = new Set(['signoff-only', 'strict', 'off']);

export function receiptPath(gitDir) {
    return path.join(gitDir, RECEIPT_FILENAME);
}

/**
 * Loads optional `.evidence-guard.json` from the repository root.
 */
export function loadConfig(root) {
    const configPath = path.join(root, CONFIG_FILENAME);
    const defaults = { requiredChecks: [], allowWipCommit: false, claimCheck: 'signoff-only' };
    if (!fs.existsSync(configPath)) return defaults;

    try {
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const requiredChecks = Array.isArray(raw.requiredChecks)
            ? raw.requiredChecks
                  .filter((item) => item && typeof item.name === 'string' && item.name.trim())
                  .map((item) => ({
                      name: item.name.trim(),
                      command: typeof item.command === 'string' ? item.command.trim() : '',
                  }))
            : [];
        const rawClaimCheck = typeof raw.claimCheck === 'string' ? raw.claimCheck.trim().toLowerCase() : '';
        const claimCheck = VALID_CLAIM_CHECK_MODES.has(rawClaimCheck) ? rawClaimCheck : 'signoff-only';
        return {
            requiredChecks,
            allowWipCommit: Boolean(raw.allowWipCommit),
            claimCheck,
        };
    } catch {
        return defaults;
    }
}

/**
 * Walks up from `cwd` without spawning `git` to load `.evidence-guard.json` if present.
 */
export function loadConfigFromCwd(cwd = process.cwd()) {
    let dir = path.resolve(cwd);
    for (;;) {
        const candidate = path.join(dir, CONFIG_FILENAME);
        if (fs.existsSync(candidate)) {
            return loadConfig(dir);
        }
        if (fs.existsSync(path.join(dir, '.git'))) {
            return { requiredChecks: [], allowWipCommit: false, claimCheck: 'signoff-only' };
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            return { requiredChecks: [], allowWipCommit: false, claimCheck: 'signoff-only' };
        }
        dir = parent;
    }
}

export function readReceipts(gitDir) {
    const file = receiptPath(gitDir);
    if (!fs.existsSync(file)) return { version: 1, checks: {} };
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || typeof parsed.checks !== 'object' || !parsed.checks) {
            return { version: 1, checks: {} };
        }
        return { version: parsed.version ?? 1, checks: parsed.checks };
    } catch {
        return { version: 1, checks: {} };
    }
}

export function writeCheckReceipt(gitDir, record) {
    const receipts = readReceipts(gitDir);
    receipts.version = 1;
    receipts.checks[record.name] = record;
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(receiptPath(gitDir), `${JSON.stringify(receipts, null, 2)}\n`, 'utf8');
    return receipts;
}

/**
 * Evaluates stored verification receipts against `targetTreeHash` and repo config.
 */
export function evaluateReceipts({ gitDir, root, targetTreeHash }) {
    const config = loadConfig(root);
    const receipts = readReceipts(gitDir);

    if (config.requiredChecks.length > 0) {
        const missing = [];
        const failed = [];
        const stale = [];
        const mismatched = [];
        const passedChecks = [];

        for (const { name, command } of config.requiredChecks) {
            const r = receipts.checks[name];
            if (!r) {
                missing.push(name);
                continue;
            }
            if (!r.passed || r.exitCode !== 0) {
                failed.push(name);
                continue;
            }
            if (r.treeHash !== targetTreeHash) {
                stale.push(name);
                continue;
            }
            if (command && String(r.command ?? '').trim() !== command.trim()) {
                mismatched.push(name);
                continue;
            }
            passedChecks.push(name);
        }

        const ok =
            missing.length === 0 &&
            failed.length === 0 &&
            stale.length === 0 &&
            mismatched.length === 0;

        return { ok, missing, failed, stale, mismatched, passedChecks, required: true };
    }

    const all = Object.values(receipts.checks);
    const passedOnTarget = all.filter(
        (r) => r && r.passed && r.exitCode === 0 && r.treeHash === targetTreeHash,
    );
    const failedOnTarget = all.filter(
        (r) => r && (!r.passed || r.exitCode !== 0) && r.treeHash === targetTreeHash,
    );
    const stale = all.filter((r) => r && r.passed && r.treeHash !== targetTreeHash);
    const ok = passedOnTarget.length > 0 && failedOnTarget.length === 0;

    return {
        ok,
        missing: [],
        failed: failedOnTarget.map((r) => r.name),
        stale: stale.map((r) => r.name),
        mismatched: [],
        passedChecks: passedOnTarget.map((r) => r.name),
        required: false,
    };
}
