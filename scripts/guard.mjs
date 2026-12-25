import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getGitState } from './fingerprint.mjs';
import { evaluateReceipts, loadConfig, loadConfigFromCwd } from './receipt.mjs';
import { isNoopCommand, runVerify } from './verify.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const FILE_TOOLS = new Set(['Read', ...EDIT_TOOLS]);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const FILE_READ_MCP_RE = /^mcp__(?:filesystem|files)__(?:read|list|search|get)/i;

const CLAIM_PATTERNS = [
    {
        kind: 'legacy parity',
        re: /giống (?:hệt )?(?:với )?hệ (?:thống )?cũ|khớp (?:hệt |hoàn toàn )?(?:với )?hệ (?:thống )?cũ|\b(?:matches|identical to|same as|parity with) (?:the )?legacy\b/i,
    },
    {
        kind: 'bug-freeness',
        re: /không (?:có|còn|phát hiện) (?:bug|finding)(?: nào)?|không còn lỗi|hết (?:lỗi|bug)|sạch (?:lỗi|bug)|\b(?:0|zero|no)\s+findings?\b|\bfindings?\s*:\s*(?:0|none)\b|\bno (?:more )?(?:bugs|defects|regressions)\b|\bbug[- ]free\b|\bzero (?:bugs|regressions)\b/i,
    },
    {
        kind: 'merge readiness',
        re: /(?:đạt|sẵn sàng|an toàn|đủ điều kiện)(?: để)? (?:merge|release|deploy)|\bready (?:to|for) (?:merge|release|ship|deploy)\b|\bsafe to (?:merge|release|ship|deploy)\b/i,
    },
];

const STRICT_CLAIM_PATTERNS = [
    ...CLAIM_PATTERNS,
    {
        kind: 'legacy parity',
        re: /tương đương (?:với )?hệ (?:thống )?cũ|\bequivalent to (?:the )?legacy\b/i,
    },
    {
        kind: 'bug-freeness',
        re: /không (?:có|phát hiện) (?:lỗi|vấn đề)(?: nào)?|\bno (?:more )?issues\b|\bzero issues\b/i,
    },
];

const HEDGE_RE =
    /chưa kiểm chứng|chưa xác nhận|chưa chắc|chưa (?:giống|khớp|đạt|sẵn sàng)|không (?:khớp|giống)|có thể|\bnếu\b|giả sử|theo (?:code|mã nguồn)(?: hiện tại)?|dựa (?:trên|vào) code|về (?:mặt )?lý thuyết|\bunverified\b|\bnot (?:verified|yet|ready|safe)\b|\bbased on (?:the )?(?:code|source|reading)\b|\b(?:if|when|whenever|unless|assuming|would|should|could|may|might|probably|theoretically)\b/i;

const MOCK_INDICATORS = [
    {
        label: 'page.route / route.fulfill',
        re: /\b(?:page|context)\.route\s*\(|\broute\.(?:fulfill|abort|continue)\s*\(|\bcy\.intercept\s*\(/,
    },
    {
        label: 'mockResolvedValue / spy mock',
        re: /\b(?:mockResolvedValue(?:Once)?|mockRejectedValue(?:Once)?|mockReturnValue(?:Once)?|mockImplementation(?:Once)?)\b|\b(?:vi|jest)\.(?:mock|doMock|spyOn)\s*\(|\bsinon\.(?:stub|mock|fake)\b/,
    },
    {
        label: 'msw / HTTP mock',
        re: /\bmsw\b|\bsetupServer\s*\(|\bsetupWorker\s*\(|\bHttpResponse\.json\s*\(|\bnock\s*\(|\bfetchMock\b/,
    },
    {
        label: 'custom mock/fixture',
        re: /(?:^|[\s"'`\\/._-])(?:__mocks__|__fixtures__|fixtures?|mocks?|fake[-_]?data|dummy[-_]?data)(?:[\s"'`\\/._-]|$)|\b(?:mockData|fakeData|dummyData|mockResponse|mockPayload|fixtureData)\b/i,
    },
];

const MOCK_LABEL_RE = /\bmock(?:ed|ing|s)?\b|dữ liệu giả|giả lập|\bfake data\b/i;
const UNCOVERED_GAP_RE =
    /(?:chưa|không)\s+(?:được\s+)?(?:phủ|bao phủ|kiểm tra|kiểm chứng|test|chạy|cover|xác nhận)|ngoài phạm vi|\bnot\s+(?:yet\s+)?covered\b|\buncovered\b|\buntested\b|\bnot\s+(?:tested|verified|checked)\s+(?:against|with|on)\b/i;
const REAL_VARIANT_RE =
    /(?:biến thể|trường hợp|mã\s+dữ\s+liệu|dữ\s+liệu\s+(?:cũ|thật|thực tế|production|prod)|bản\s+ghi|hệ\s+cũ|\bdb\b|database|production|legacy|real[- ](?:world|data|db|records|variants)|\bvariants?\b)/i;

const TEST_RUNNER_RE =
    /\b(?:playwright|vitest|jest|cypress|mocha|pytest)\b|(?:npm|pnpm|yarn|bun|npx)\s+[^\n]*\btest\b|\bnode\s+--test\b/i;

export const GUARD_SCRIPT_PATH = fileURLToPath(import.meta.url).replace(/\\/g, '/');
const RULE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rules', 'evidence-guard.md');

export function resolveRuleText(ruleText, scriptPath = GUARD_SCRIPT_PATH) {
    return String(ruleText ?? '').replaceAll('${CLAUDE_PLUGIN_ROOT}/scripts/guard.mjs', scriptPath);
}

export function stripFrontmatter(text) {
    return String(text ?? '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

function getEditedFilePath(input) {
    return String(input?.file_path ?? input?.notebook_path ?? '').trim();
}

const NON_CODE_BASENAME_RE =
    /^(?:license|copying|notice|authors|contributors|changelog|\.gitignore|\.gitattributes|\.editorconfig)$/i;

function isDocPath(filePath) {
    const normalized = String(filePath ?? '').replace(/\\/g, '/').trim();
    if (!normalized) return false;
    if (/\.(md|mdx|txt|rst)$/i.test(normalized)) return true;
    if (/(?:^|\/)(?:docs|works)\//i.test(normalized)) return true;
    const base = path.posix.basename(normalized);
    return NON_CODE_BASENAME_RE.test(base);
}

function isPathInsideRoot(filePath, cwd, root) {
    const raw = String(filePath ?? '').trim();
    if (!raw) return false;
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
    let child = resolved;
    let parent = path.resolve(root);
    if (process.platform === 'win32' || process.platform === 'darwin') {
        child = child.toLowerCase();
        parent = parent.toLowerCase();
    }
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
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

function extractToolResultText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((item) => (typeof item === 'string' ? item : String(item?.text ?? item?.content ?? '')))
        .filter(Boolean)
        .join('\n');
}

function findMatchingTool(tools, toolUseId) {
    if (!toolUseId) return null;
    for (let i = tools.length - 1; i >= 0; i--) {
        if (tools[i].id === toolUseId && tools[i].results.length === 0) return tools[i];
    }
    for (let i = tools.length - 1; i >= 0; i--) {
        if (tools[i].id === toolUseId) return tools[i];
    }
    return null;
}

export function lastTurn(entries) {
    let start = 0;
    entries.forEach((entry, index) => {
        if (isUserPrompt(entry)) start = index + 1;
    });
    const tools = [];
    let finalText = [];
    for (const entry of entries.slice(start)) {
        if (entry.type === 'assistant' && Array.isArray(entry.message?.content)) {
            for (const block of entry.message.content) {
                if (block.type === 'tool_use') {
                    tools.push({
                        id: block.id ?? '',
                        name: block.name,
                        input: block.input ?? {},
                        results: [],
                        hasError: false,
                    });
                    finalText = [];
                } else if (block.type === 'text') {
                    finalText.push(String(block.text ?? ''));
                }
            }
            continue;
        }
        if (entry.type === 'user' && Array.isArray(entry.message?.content)) {
            for (const block of entry.message.content) {
                if (block.type !== 'tool_result') continue;
                const target = findMatchingTool(tools, block.tool_use_id);
                if (!target) continue;
                target.results.push(extractToolResultText(block.content));
                if (block.is_error === true) target.hasError = true;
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
export function findUnverifiedClaim(text, mode = 'signoff-only') {
    if (mode === 'off') return null;
    const patterns = mode === 'strict' ? STRICT_CLAIM_PATTERNS : CLAIM_PATTERNS;
    for (const sentence of stripQuoted(String(text ?? '')).split(/(?<![0-9])\.(?![0-9])|[!?\n]+/)) {
        if (HEDGE_RE.test(sentence)) continue;
        for (const { kind, re } of patterns) {
            const match = sentence.match(re);
            if (match) return { kind, phrase: match[0] };
        }
    }
    return null;
}

function isExecutionTool(tool) {
    if (SHELL_TOOLS.has(tool.name)) return !isNoopCommand(tool.input?.command);
    return String(tool.name).startsWith('mcp__') && !FILE_READ_MCP_RE.test(String(tool.name));
}

function findMockLabels(text) {
    const labels = [];
    for (const { label, re } of MOCK_INDICATORS) {
        if (re.test(text)) labels.push(label);
    }
    return labels;
}

function collectTurnFileMockSignals(tools) {
    const signals = [];
    for (const tool of tools) {
        if (!FILE_TOOLS.has(tool.name)) continue;
        const filePath = getEditedFilePath(tool.input);
        const text = [
            filePath,
            String(tool.input?.content ?? ''),
            String(tool.input?.new_string ?? ''),
            tool.input?.edits ? JSON.stringify(tool.input.edits) : '',
            tool.results.join('\n'),
        ].join('\n');
        const labels = findMockLabels(text);
        if (labels.length > 0) {
            signals.push({ filePath, labels });
        }
    }
    return signals;
}

function isTestRunnerCommand(tool) {
    return SHELL_TOOLS.has(tool.name) && TEST_RUNNER_RE.test(String(tool.input?.command ?? ''));
}

function commandReferencesTaintedFile(tool, taintedFiles) {
    if (!SHELL_TOOLS.has(tool.name)) return false;
    const haystack = `${String(tool.input?.command ?? '')}\n${tool.results.join('\n')}`.toLowerCase();
    for (const filePath of taintedFiles) {
        if (!filePath) continue;
        const normalized = filePath.replace(/\\/g, '/').toLowerCase();
        const base = path.posix.basename(normalized);
        if (haystack.includes(normalized) || (base.length >= 4 && haystack.includes(base))) {
            return true;
        }
    }
    return false;
}

function detectMockTaint(execTool, fileMockSignals) {
    const directText = `${JSON.stringify(execTool.input)}\n${execTool.results.join('\n')}`;
    const directLabels = findMockLabels(directText);
    if (directLabels.length > 0) {
        return { tainted: true, labels: directLabels };
    }
    if (fileMockSignals.length > 0) {
        const taintedFiles = fileMockSignals.map((s) => s.filePath).filter(Boolean);
        if (isTestRunnerCommand(execTool) || commandReferencesTaintedFile(execTool, taintedFiles)) {
            const labels = [...new Set(fileMockSignals.flatMap((s) => s.labels))];
            return { tainted: true, labels };
        }
    }
    return { tainted: false, labels: [] };
}

function hasMockDisclosure(text) {
    return MOCK_LABEL_RE.test(text) && UNCOVERED_GAP_RE.test(text) && REAL_VARIANT_RE.test(text);
}

function unwrapVerifyCommand(command) {
    const cmd = String(command ?? '').trim();
    const verifyMatch = cmd.match(/guard\.mjs["']?\s+verify\b[\s\S]*?\s--\s+([\s\S]+)$/i);
    return verifyMatch ? verifyMatch[1].trim() : cmd;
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
    if (/\bgit\s+(?:-\S+\s+)*push\b|\bgh\s+pr\s+(?:create|merge)\b/i.test(cmd)) {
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

function evaluateStop(input, mode) {
    if (input?.stop_hook_active) return null;

    const isSubagent =
        mode === 'subagent-stop' ||
        input?.hook_event_name === 'SubagentStop' ||
        Boolean(input?.agent_transcript_path);
    const transcriptPath = isSubagent ? input?.agent_transcript_path : input?.transcript_path;
    const hasTranscript = Boolean(transcriptPath && fs.existsSync(transcriptPath));
    const cwd = input?.cwd || process.cwd();
    const claimMode = loadConfigFromCwd(cwd).claimCheck;

    if (hasTranscript) {
        const turn = lastTurn(readJsonl(transcriptPath));
        if (!turn.finalText.trim() && typeof input?.last_assistant_message === 'string') {
            turn.finalText = input.last_assistant_message;
        }
        const editedCode = hasCodeEdit(turn.tools);
        const claim = findUnverifiedClaim(turn.finalText, claimMode);

        if (!editedCode && !claim) return null;

        if (editedCode) {
            const treeBlock = checkTreeOnStop(input, turn.tools);
            if (treeBlock) return treeBlock;
        }
        if (claim) {
            return checkClaimOnStop(turn, claim);
        }
        return null;
    }

    if (typeof input?.last_assistant_message === 'string') {
        const claim = findUnverifiedClaim(input.last_assistant_message, claimMode);
        if (claim) {
            return checkClaimOnStop({ tools: [], finalText: input.last_assistant_message }, claim);
        }
    }

    return null;
}

/**
 * Stop hook handler: blocks once if code was edited without a passing receipt or a certainty claim lacks valid evidence.
 */
export function handleStop(input) {
    return evaluateStop(input, 'stop');
}

/**
 * SubagentStop hook handler: evaluates `agent_transcript_path` (never parent `transcript_path`) for unverified claims or edits.
 */
export function handleSubagentStop(input) {
    return evaluateStop(input, 'subagent-stop');
}

function checkClaimOnStop(turn, claim = findUnverifiedClaim(turn.finalText)) {
    if (!claim) return null;

    const execTools = turn.tools.filter(isExecutionTool);
    if (execTools.length === 0) {
        return {
            decision: 'block',
            reason: `evidence-guard: the final answer claims ${claim.kind} ("${claim.phrase}"), but this turn ran no real check. Run a real check and quote the command and concrete result (exit code, HTTP status, or row count), or mark the claim as "chưa kiểm chứng" / "unverified" and name what was not checked.`,
        };
    }

    const succeededExecs = execTools.filter(
        (t) => !t.hasError && !t.results.some((r) => /\[evidence-guard\] FAIL\b/i.test(r)),
    );
    if (succeededExecs.length === 0) {
        return {
            decision: 'block',
            reason: `evidence-guard: the final answer claims ${claim.kind} ("${claim.phrase}"), but the executed check(s) in this turn failed. Fix and re-run verification, or report the failure / mark as "chưa kiểm chứng" / "unverified".`,
        };
    }

    const fileMockSignals = collectTurnFileMockSignals(turn.tools);
    const cleanExecs = [];
    const mockExecs = [];
    const mockLabels = new Set();

    for (const execTool of succeededExecs) {
        const taint = detectMockTaint(execTool, fileMockSignals);
        if (taint.tainted) {
            mockExecs.push(execTool);
            for (const label of taint.labels) mockLabels.add(label);
        } else {
            cleanExecs.push(execTool);
        }
    }

    if (cleanExecs.length === 0 && mockExecs.length > 0 && !hasMockDisclosure(turn.finalText)) {
        const detected = [...mockLabels].join(', ');
        return {
            decision: 'block',
            reason: `evidence-guard: the final answer claims ${claim.kind} ("${claim.phrase}") using only mock/fake data (${detected}) without proper disclosure. Verify against real data/DB, or explicitly label "mock" / "dữ liệu giả" and name the real-world/DB variants not covered.`,
        };
    }

    return null;
}

function hasPassingRealCheckAfterLastCodeEdit(turnTools, config, cwd, root) {
    let lastCodeEditIdx = -1;
    for (let i = turnTools.length - 1; i >= 0; i--) {
        const t = turnTools[i];
        const filePath = getEditedFilePath(t.input);
        if (EDIT_TOOLS.has(t.name) && !isDocPath(filePath) && isPathInsideRoot(filePath, cwd, root)) {
            lastCodeEditIdx = i;
            break;
        }
    }
    if (lastCodeEditIdx === -1) return true;

    const afterEdit = turnTools.slice(lastCodeEditIdx + 1);
    const fileMockSignals = collectTurnFileMockSignals(turnTools);
    const passingCleanShell = afterEdit.filter(
        (t) =>
            SHELL_TOOLS.has(t.name) &&
            !isNoopCommand(t.input?.command) &&
            !t.hasError &&
            !t.results.some((r) => /\[evidence-guard\] FAIL\b/i.test(r)) &&
            !detectMockTaint(t, fileMockSignals).tainted,
    );

    if (passingCleanShell.length === 0) return false;
    if (config.requiredChecks.length === 0) return true;

    return config.requiredChecks.every((req) => {
        const expected = req.command.trim();
        if (!expected) return true;
        return passingCleanShell.some((t) => {
            const raw = String(t.input?.command ?? '').trim();
            return raw === expected || unwrapVerifyCommand(raw) === expected;
        });
    });
}

function checkTreeOnStop(input, turnTools) {
    const cwd = input?.cwd || process.cwd();
    const gitState = getGitState(cwd);
    if (!gitState || !gitState.dirty) return null;

    if (turnTools) {
        const repoCodeEdits = turnTools.filter(({ name, input: inp }) => {
            if (!EDIT_TOOLS.has(name)) return false;
            const filePath = getEditedFilePath(inp);
            return !isDocPath(filePath) && isPathInsideRoot(filePath, cwd, gitState.root);
        });
        if (repoCodeEdits.length === 0) return null;
    }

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
                editsAfterVerify.every(({ input: inp }) => {
                    const filePath = getEditedFilePath(inp);
                    return isDocPath(filePath) || !isPathInsideRoot(filePath, cwd, gitState.root);
                }) &&
                evalResult.missing.length === 0 &&
                evalResult.failed.length === 0 &&
                evalResult.mismatched.length === 0 &&
                evalResult.stale.length > 0;
            if (onlyStaleFromDocs) return null;
        }
        if (hasPassingRealCheckAfterLastCodeEdit(turnTools, config, cwd, gitState.root)) return null;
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
        const rule = stripFrontmatter(fs.readFileSync(RULE_PATH, 'utf8'));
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
        return;
    }
    if (mode === 'subagent-stop') {
        const out = handleSubagentStop(readStdin());
        if (out) process.stdout.write(JSON.stringify(out));
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv[2]);
}
