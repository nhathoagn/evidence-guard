import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handlePreToolUse, handleStop, resolveRuleText } from '../scripts/guard.mjs';

// omp injects rules/evidence-guard.md verbatim; the ${CLAUDE_PLUGIN_ROOT} token is only resolved
// for Claude's SessionStart path, so before_agent_start rewrites it in the prepared system prompt.

const OMP_TO_CLAUDE_TOOLS = {
    bash: 'Bash',
    read: 'Read',
    write: 'Write',
    edit: 'Edit',
    ast_edit: 'Edit',
    multi_edit: 'MultiEdit',
    notebook_edit: 'NotebookEdit',
    glob: 'Glob',
    grep: 'Grep',
};

export function mapOmpToolName(name) {
    return OMP_TO_CLAUDE_TOOLS[String(name)] ?? String(name ?? '');
}

export function mapOmpToolInput(name, args) {
    const input = args && typeof args === 'object' ? { ...args } : {};
    if (input.file_path === undefined && typeof input.path === 'string') {
        input.file_path = input.path;
    }
    return input;
}

function toolResultText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((block) => (typeof block === 'string' ? block : String(block?.text ?? '')))
        .filter(Boolean)
        .join('\n');
}

function textBlocks(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n');
}

export function ompMessageToClaudeEntries(message) {
    if (!message || typeof message !== 'object') return [];
    if (message.role === 'toolResult') {
        const toolUseId = String(message.toolCallId ?? '');
        if (!toolUseId) return [];
        const block = {
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: toolResultText(message.content),
        };
        if (message.isError === true) block.is_error = true;
        return [{ type: 'user', message: { role: 'user', content: [block] } }];
    }
    if (message.role === 'assistant') {
        const blocks = [];
        for (const raw of Array.isArray(message.content) ? message.content : []) {
            if (!raw || typeof raw !== 'object') continue;
            if (raw.type === 'text' && typeof raw.text === 'string') {
                blocks.push({ type: 'text', text: raw.text });
            } else if (raw.type === 'thinking' && typeof raw.thinking === 'string') {
                blocks.push({ type: 'thinking', thinking: raw.thinking });
            } else if (raw.type === 'toolCall' && typeof raw.name === 'string') {
                blocks.push({
                    type: 'tool_use',
                    id: raw.id ?? '',
                    name: mapOmpToolName(raw.name),
                    input: mapOmpToolInput(raw.name, raw.arguments),
                });
            }
        }
        return blocks.length ? [{ type: 'assistant', message: { role: 'assistant', content: blocks } }] : [];
    }
    if (message.role === 'user') {
        return [{ type: 'user', message: { role: 'user', content: textBlocks(message.content) } }];
    }
    return [];
}

export function ompMessagesToClaudeJsonl(messages) {
    const lines = [];
    for (const message of Array.isArray(messages) ? messages : []) {
        for (const entry of ompMessageToClaudeEntries(message)) {
            lines.push(JSON.stringify(entry));
        }
    }
    return lines.length ? `${lines.join('\n')}\n` : '';
}

const transcripts = new Map();

function sessionKey(event, ctx) {
    try {
        const id = event?.session_id ?? ctx?.sessionManager?.getSessionId?.();
        if (typeof id === 'string' && id) return id.replace(/[^A-Za-z0-9._-]/g, '_');
    } catch {
        // fall through to pid key
    }
    return `pid-${process.pid}`;
}

export function writeOmpTranscript(key, messages) {
    const transcriptPath = transcripts.get(key)
        ?? path.join(os.tmpdir(), `evidence-guard-${key}-${randomUUID()}.jsonl`);
    fs.writeFileSync(transcriptPath, ompMessagesToClaudeJsonl(messages), { mode: 0o600 });
    transcripts.set(key, transcriptPath);
    return transcriptPath;
}

export function evalGatedCommand(code) {
  const text = String(code ?? '');
  if (/\b(?:d|draft)\s*\.\s*commit\s*\(|\bcommit\s*\.\s*draft\s*\([\s\S]*?\.\s*commit\s*\(/.test(text)
      || /\bgit\s+(?:-\S+\s+)*commit\b/i.test(text)) {
    return 'git commit';
  }
  if (/\bgit\s+(?:-\S+\s+)*push\b|\bgh\s+pr\s+(?:create|merge)\b/i.test(text)) {
    return 'git push';
  }
  return '';
}

export function handleToolCall(event, ctx) {
    try {
        if (!event || (event.toolName !== 'bash' && event.toolName !== 'eval')) return undefined;
        const input = event.input && typeof event.input === 'object' ? event.input : {};
        const command = event.toolName === 'bash' ? input.command : evalGatedCommand(input.code);
        if (!command) return undefined;
        const out = handlePreToolUse({
            tool_name: 'Bash',
            tool_input: { command },
            cwd: ctx?.cwd ?? input.cwd,
        });
        const decision = out?.hookSpecificOutput;
        if (decision?.permissionDecision === 'deny' || decision?.permissionDecision === 'ask') {
            return {
                block: true,
                reason: String(decision.permissionDecisionReason ?? 'evidence-guard blocked this command.'),
            };
        }
        return undefined;
    } catch {
        return undefined;
    }
}

export function handleAgentEnd(event, ctx) {
    try {
        if (!Array.isArray(event?.messages)) return;
        writeOmpTranscript(sessionKey(event, ctx), event.messages);
    } catch {
        // transcript capture is best-effort; session_stop still gates via the git tree
    }
}

export function handleSessionStop(event, ctx) {
    try {
        if (!event) return undefined;
        const key = sessionKey(event, ctx);
        const transcriptPath = Array.isArray(event.messages) && event.messages.length > 0
            ? writeOmpTranscript(key, event.messages)
            : transcripts.get(key);
        const lastAssistant = textBlocks(event.last_assistant_message?.content);
        const out = handleStop({
            transcript_path: transcriptPath,
            cwd: ctx?.cwd ?? process.cwd(),
            stop_hook_active: false,
            ...(lastAssistant ? { last_assistant_message: lastAssistant } : {}),
        });
        if (out?.decision === 'block') return { decision: 'block', reason: out.reason };
        return undefined;
    } catch {
        return undefined;
    }
}

function handleSessionShutdown(event, ctx) {
    try {
        const key = sessionKey(event, ctx);
        const transcriptPath = transcripts.get(key);
        if (transcriptPath) fs.rmSync(transcriptPath, { force: true });
        transcripts.delete(key);
    } catch {
        // temp-file cleanup is best-effort
    }
}

function handleBeforeAgentStart(event) {
    try {
        const base = event?.systemPrompt;
        if (typeof base === 'string') {
            return base.includes('${CLAUDE_PLUGIN_ROOT}') ? { systemPrompt: resolveRuleText(base) } : undefined;
        }
        if (!Array.isArray(base)) return undefined;
        if (!base.some((part) => String(part).includes('${CLAUDE_PLUGIN_ROOT}'))) return undefined;
        return { systemPrompt: base.map((part) => resolveRuleText(part)) };
    } catch {
        return undefined;
    }
}

export default function (pi) {
    pi.setLabel?.('evidence-guard');
    pi.on('tool_call', handleToolCall);
    pi.on('agent_end', handleAgentEnd);
    pi.on('session_stop', handleSessionStop);
    pi.on('session_shutdown', handleSessionShutdown);
    pi.on('before_agent_start', handleBeforeAgentStart);
}
