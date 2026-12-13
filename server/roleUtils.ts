import type { MessageRole } from '../src/types/archive.ts';

export interface RoleResolution {
  role: MessageRole;
  originalRole: string | null;
  recognized: boolean;
}

const EXACT_USER_ROLES = new Set([
  'user',
  'human',
  'you',
  'you said',
  'prompt',
  'me',
  'customer',
  'client',
  'question',
  'user_message',
  'user-message',
  'message-user',
  'from-user',
  'author-user',
  'user-query',
]);

const EXACT_ASSISTANT_ROLES = new Set([
  'assistant',
  'model',
  'chatgpt',
  'chatgpt said',
  'gpt',
  'gpt-3',
  'gpt-3.5',
  'gpt-4',
  'gpt-4o',
  'openai',
  'claude',
  'anthropic',
  'gemini',
  'bard',
  'ai',
  'bot',
  'response',
  'answer',
  'completion',
  'assistant_message',
  'assistant-message',
  'message-assistant',
  'from-assistant',
  'author-assistant',
  'model-response',
  'font-claude-message',
]);

const EXACT_SYSTEM_ROLES = new Set([
  'system',
  'system_message',
  'system-message',
  'system prompt',
  'system_prompt',
]);

const EXACT_DEVELOPER_ROLES = new Set([
  'developer',
  'developer_message',
  'developer-message',
  'developer_prompt',
  'developer prompt',
]);

const EXACT_TOOL_ROLES = new Set([
  'tool',
  'function',
  'function_call',
  'function-call',
  'tool_call',
  'tool-call',
  'tool_use',
  'tool-use',
  'tool_result',
  'tool-result',
  'tool_response',
  'tool-response',
  'plugin',
]);

export function extractRawRoleString(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const candidate =
      obj.role ?? obj.type ?? obj.sender ?? obj.from ?? obj.author_role ?? obj.name ?? obj.speaker;
    if (typeof candidate === 'string') return candidate.trim();
  }
  return '';
}

/**
 * Strictly maps an explicit role string/object or boolean hint into a canonical MessageRole.
 * Never falls back to 'assistant' when a role is missing or unrecognized — preserves 'unknown'.
 */
export function resolveMessageRole(
  rawRole: unknown,
  hints?: { isUser?: unknown }
): RoleResolution {
  const originalStr = extractRawRoleString(rawRole);
  const normalized = originalStr.toLowerCase().replace(/\s+/g, ' ').trim();

  if (!normalized) {
    if (typeof hints?.isUser === 'boolean') {
      return {
        role: hints.isUser ? 'user' : 'assistant',
        originalRole: hints.isUser ? 'is_user:true' : 'is_user:false',
        recognized: true,
      };
    }
    return { role: 'unknown', originalRole: null, recognized: false };
  }

  if (EXACT_USER_ROLES.has(normalized)) {
    return { role: 'user', originalRole: originalStr, recognized: true };
  }
  if (EXACT_ASSISTANT_ROLES.has(normalized)) {
    return { role: 'assistant', originalRole: originalStr, recognized: true };
  }
  if (EXACT_SYSTEM_ROLES.has(normalized)) {
    return { role: 'system', originalRole: originalStr, recognized: true };
  }
  if (EXACT_DEVELOPER_ROLES.has(normalized)) {
    return { role: 'developer', originalRole: originalStr, recognized: true };
  }
  if (EXACT_TOOL_ROLES.has(normalized)) {
    return { role: 'tool', originalRole: originalStr, recognized: true };
  }

  // Tokenized inspection for multi-class / label strings (e.g. "chat-message user-turn", "You said:")
  const cleaned = normalized.replace(/[:\-_]+/g, ' ').trim();
  const tokens = new Set(cleaned.split(/\s+/).filter(Boolean));

  const hasUserToken =
    tokens.has('user') ||
    tokens.has('human') ||
    tokens.has('prompt') ||
    cleaned === 'you' ||
    cleaned === 'you said' ||
    cleaned.startsWith('you said ');

  const hasAssistantToken =
    tokens.has('assistant') ||
    tokens.has('model') ||
    tokens.has('chatgpt') ||
    tokens.has('claude') ||
    tokens.has('gemini') ||
    tokens.has('gpt') ||
    tokens.has('bot') ||
    tokens.has('ai');

  const hasSystemToken = tokens.has('system');
  const hasDeveloperToken = tokens.has('developer');
  const hasToolToken = tokens.has('tool') || tokens.has('function');

  // Only match when unambiguous (avoid matching a string that mentions both user and assistant)
  const matchCount =
    Number(hasUserToken) +
    Number(hasAssistantToken) +
    Number(hasSystemToken) +
    Number(hasDeveloperToken) +
    Number(hasToolToken);

  if (matchCount === 1) {
    if (hasUserToken) return { role: 'user', originalRole: originalStr, recognized: true };
    if (hasAssistantToken) return { role: 'assistant', originalRole: originalStr, recognized: true };
    if (hasSystemToken) return { role: 'system', originalRole: originalStr, recognized: true };
    if (hasDeveloperToken) return { role: 'developer', originalRole: originalStr, recognized: true };
    if (hasToolToken) return { role: 'tool', originalRole: originalStr, recognized: true };
  }

  return {
    role: 'unknown',
    originalRole: originalStr,
    recognized: false,
  };
}

export function defaultAuthorNameForRole(role: MessageRole, originalRole?: string | null, assistantBrand = 'Assistant'): string {
  switch (role) {
    case 'user':
      return 'User';
    case 'assistant':
      return assistantBrand;
    case 'system':
      return 'System';
    case 'developer':
      return 'Developer';
    case 'tool':
      return 'Tool';
    case 'unknown':
    default:
      return originalRole ? `Unknown (${originalRole})` : 'Unknown Role';
  }
}
