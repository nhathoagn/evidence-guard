import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getGitState } from './fingerprint.mjs';
import { evaluateReceipts, loadConfig } from './receipt.mjs';
import { isNoopCommand, runVerify } from './verify.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const CLAIM_PATTERNS = [
    {
        kind: 'legacy parity',
        re: /giống (?:hệt )?(?:với )?hệ (?:thống )?cũ|khớp (?:với )?hệ (?:thống )?cũ|\b(?:matches|identical to|same as|parity with) (?:the )?legacy\b/i,
    },
    {
        kind: 'bug-freeness',
        re: /không (?:có|còn) (?:lỗi|bug)|hết (?:lỗi|bug)|\bno (?:more )?bugs\b|\bbug[- ]free\b|\bzero bugs\b/i,
    },
    {
        kind: 'merge readiness',
        re: /(?:đạt|sẵn sàng)(?: để)? (?:merge|release)|\bready (?:to|for) (?:merge|release|ship)\b|\bsafe to merge\b/i,
    },
];

const HEDGE_RE =
    /chưa kiểm chứng|chưa xác nhận|chưa chắc|chưa (?:giống|khớp|đạt|sẵn sàng)|có thể|\bunverified\b|\bnot (?:verified|yet|ready|safe)\b|\bmay\b|\bmight\b|\bprobably\b/i;

export const GUARD_SCRIPT_PATH = fileURLToPath(import.meta.url).replace(/\\/g, '/');

export function resolveRuleText(ruleText, scriptPath = GUARD_SCRIPT_PATH) {
    return String(ruleText ?? '').replaceAll('${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs', scriptPath);
}

function getEditedFilePath(input) {
    return String(input?.file_path ?? input?.notebook_path ?? '').trim();
}

function isDocPath(filePath) {
    return /\.(md|mdx|txt|rst)$/i.test(filePath);
}

function isVerifyBashTool(tool) {
    return tool.name === 'Bash' && /guard\.mjs["']?\s+verify\b/i.test(String(tool.input?.command ?? ''));
}

function readJsonl(file) {
    const entries = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
            entries.push(JSON.parse(line));
        } catch {
            continue;
        }
    }
    return entries;
}

function isUserPrompt(entry) {
    if (entry.type !== 'user' || entry.isMeta) return false;
    const content = entry.message?.content;
    if (typeof content === 'string') return true;
    return Array.isArray(content) && !content.some((block) => block.type === 'tool_result');
}

export function lastTurn(entries) {
    let start = 0;
    entries.forEach((entry, index) => {
        if (isUserPrompt(entry)) start = index + 1;
    });
    const tools = [];
    let finalText = [];
    for (const entry of entries.slice(start)) {
        if (entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
        for (const block of entry.message.content) {
            if (block.type === 'tool_use') {
                tools.push({ name: block.name, input: block.input ?? {} });
                finalText = [];
            } else if (block.type === 'text') {
                finalText.push(String(block.text ?? ''));
            }
        }
    }
    return { tools, finalText: finalText.join('\n') };
}

function stripQuoted(text) {
    return text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`\n]*`/g, ' ')
        .replace(/"[^"\n]*"/g, ' ')
        .replace(/“[^”\n]*”/g, ' ');
}

/**
 * Returns the first unhedged certainty claim in `text`, or null. Quoted text and code are ignored.
 */
export function findUnverifiedClaim(text) {
    for (const sentence of stripQuoted(String(text ?? '')).split(/[.!?\n]+/)) {
        if (HEDGE_RE.test(sentence)) continue;
        for (const { kind, re } of CLAIM_PATTERNS) {
            const match = sentence.match(re);
            if (match) return { kind, phrase: match[0] };
        }
    }
    return null;
}

function hasExecutionEvidence(tools) {
    return tools.some(({ name, input }) =>
        SHELL_TOOLS.has(name) ? !isNoopCommand(input?.command) : String(name).startsWith('mcp__'),
    );
}

function hasCodeEdit(tools) {
    return tools.some(({ name, input }) => EDIT_TOOLS.has(name) && !isDocPath(getEditedFilePath(input)));
}

/**
 * Classifies whether a Bash command touches gated commit/push/PR operations or receipt tampering.
 */
export function classifyBashGate(command) {
    const cmd = String(command ?? '');
    if (!cmd.trim()) return null;

    if (
        /evidence-guard\.json/i.test(cmd) &&
        !/^\s*node\s+[^&|;]*guard\.mjs["']?\s+status\b/i.test(cmd)
    ) {
        return 'tamper';
    }

    if (/--help\b|-h\b|--dry-run\b/i.test(cmd)) return null;

    if (/\bgit\s+(?:-\S+\s+)*commit\b/i.test(cmd)) return 'commit';
    if (/\bgit\s+(?:-\S+\s+)*(?:push|merge)\b|\bgh\s+pr\s+(?:create|merge)\b/i.test(cmd)) {
        return 'push-or-pr';
    }

    return null;
}

function isWipCommitCommand(command) {
    const match = String(command ?? '').match(/(?:-m|--message)(?:=|\s+)(['"])([\s\S]*?)\1/);
    return Boolean(match && /^\s*WIP:/i.test(match[2]));
}

function formatVerifyHint(config, scriptPath = GUARD_SCRIPT_PATH) {
    const guardRef = `node "${scriptPath}" verify`;
    if (config.requiredChecks.length > 0) {
        return `${guardRef} --all`;
    }
    return `${guardRef} -- <your verification command>`;
}

function formatFailureSummary(evalResult, config) {
    const parts = [];
    if (evalResult.missing.length > 0) parts.push(`missing checks: ${evalResult.missing.join(', ')}`);
    if (evalResult.failed.length > 0) parts.push(`failed checks: ${evalResult.failed.join(', ')}`);
    if (evalResult.stale.length > 0) parts.push(`stale checks (code changed since verify): ${evalResult.stale.join(', ')}`);
    if (evalResult.mismatched.length > 0) parts.push(`command mismatch for: ${evalResult.mismatched.join(', ')}`);
    if (parts.length === 0) parts.push('no passing verification receipt for the current git tree');
    parts.push(`Run: ${formatVerifyHint(config)}`);
    return parts.join('; ');
}

/**
 * PreToolUse hook handler for Bash tool calls.
 */
export function handlePreToolUse(input) {
    if (input?.tool_name !== 'Bash') return null;
    if (process.env.EVIDENCE_GUARD_SKIP === '1') return null;

    const command = String(input.tool_input?.command ?? '');
    const gate = classifyBashGate(command);
    if (!gate) return null;

    if (gate === 'tamper') {
        return {
            hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason:
                    'evidence-guard: direct access to evidence-guard.json is blocked. Run verification via guard.mjs verify -- <cmd>.',
            },
        };
    }

    const cwd = input.cwd || process.cwd();
    const gitState = getGitState(cwd);
    if (!gitState) return null;

    const config = loadConfig(gitState.root);
    if (gate === 'commit' && config.allowWipCommit && isWipCommitCommand(command)) {
        return null;
    }

    const targetTreeHash = gate === 'commit' ? gitState.treeHash : (gitState.headTree || gitState.treeHash);
    const evalResult = evaluateReceipts({
        gitDir: gitState.gitDir,
        root: gitState.root,
        targetTreeHash,
    });

    if (evalResult.ok) return null;

    return {
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `evidence-guard: ${gate} blocked (${formatFailureSummary(evalResult, config)}).`,
        },
    };
}

/**
 * Stop hook handler: blocks once if code was edited in the last turn and working tree lacks a passing receipt.
 */
export function handleStop(input) {
    if (input?.stop_hook_active) return null;

    const hasTranscript = Boolean(input?.transcript_path && fs.existsSync(input.transcript_path));
    if (!hasTranscript) return checkTreeOnStop(input, null);

    const turn = lastTurn(readJsonl(input.transcript_path));
    if (hasCodeEdit(turn.tools)) {
        const treeBlock = checkTreeOnStop(input, turn.tools);
        if (treeBlock) return treeBlock;
    }
    return checkClaimOnStop(turn);
}

function checkClaimOnStop(turn) {
    if (hasExecutionEvidence(turn.tools)) return null;
    const claim = findUnverifiedClaim(turn.finalText);
    if (!claim) return null;
    return {
        decision: 'block',
        reason: `evidence-guard: the final answer claims ${claim.kind} ("${claim.phrase}"), but this turn ran no real check. Run a real check and quote the command and result, or mark the claim as "chưa kiểm chứng" / "unverified" and name what was not checked.`,
    };
}

function checkTreeOnStop(input, turnTools) {
    const cwd = input?.cwd || process.cwd();
    const gitState = getGitState(cwd);
    if (!gitState || !gitState.dirty) return null;

    const config = loadConfig(gitState.root);
    const evalResult = evaluateReceipts({
        gitDir: gitState.gitDir,
        root: gitState.root,
        targetTreeHash: gitState.treeHash,
    });

    if (evalResult.ok) return null;

    if (turnTools) {
        let lastVerifyIdx = -1;
        for (let i = turnTools.length - 1; i >= 0; i--) {
            if (isVerifyBashTool(turnTools[i])) {
                lastVerifyIdx = i;
                break;
            }
        }
        if (lastVerifyIdx !== -1) {
            const editsAfterVerify = turnTools
                .slice(lastVerifyIdx + 1)
                .filter(({ name }) => EDIT_TOOLS.has(name));
            const onlyStaleFromDocs =
                editsAfterVerify.length > 0 &&
                editsAfterVerify.every(({ input: inp }) => isDocPath(getEditedFilePath(inp))) &&
                evalResult.missing.length === 0 &&
                evalResult.failed.length === 0 &&
                evalResult.mismatched.length === 0 &&
                evalResult.stale.length > 0;
            if (onlyStaleFromDocs) return null;
        }
    }

    return {
        decision: 'block',
        reason: `evidence-guard: files in the repository were modified without a valid passing receipt for the current tree (${formatFailureSummary(evalResult, config)}). Run verification now, or clearly inform the user what remains unverified.`,
    };
}

function readStdin() {
    try {
        return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    } catch {
        return {};
    }
}

function main(mode) {
    if (mode === 'session-start') {
        readStdin();
        const rule = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'RULE.md'), 'utf8');
        process.stdout.write(
            JSON.stringify({
                hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: resolveRuleText(rule) },
            }),
        );
        return;
    }
    if (mode === 'verify') {
        process.exitCode = runVerify(process.argv.slice(3), process.cwd());
        return;
    }
    if (mode === 'status') {
        const cwd = process.cwd();
        const gitState = getGitState(cwd);
        if (!gitState) {
            process.stdout.write(`${JSON.stringify({ gitState: null, config: null, evaluation: null }, null, 2)}\n`);
            return;
        }
        const config = loadConfig(gitState.root);
        const evaluation = evaluateReceipts({
            gitDir: gitState.gitDir,
            root: gitState.root,
            targetTreeHash: gitState.treeHash,
        });
        process.stdout.write(`${JSON.stringify({ gitState, config, evaluation }, null, 2)}\n`);
        return;
    }
    if (mode === 'pre-tool-use') {
        const out = handlePreToolUse(readStdin());
        if (out) process.stdout.write(JSON.stringify(out));
        return;
    }
    if (mode === 'stop') {
        const out = handleStop(readStdin());
        if (out) process.stdout.write(JSON.stringify(out));
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv[2]);
}
