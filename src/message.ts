export type IncomingMessage = {
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group' | string;
  text: string;
  mentionsBot: boolean;
  senderId?: string;
  replyToMessageId?: string;
  threadId?: string;
  resources: MessageResource[];
};

export type MessageResource = {
  type: 'image' | 'file' | 'audio' | 'video' | 'sticker';
  fileKey: string;
  fileName?: string;
};

export function parseTextContent(content: string | undefined): string {
  if (!content) return '';
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === 'object' && typeof (parsed as { text?: unknown }).text === 'string') {
      return ((parsed as { text: string }).text ?? '').trim();
    }
    return collectText(parsed).trim();
  } catch {
    return content.trim();
  }
}

export function stripBotMention(text: string): string {
  return text
    .replace(/^\s*<at\b[^>]*>.*?<\/at>\s*/i, '')
    .replace(/^@\S+\s*/, '')
    .trim();
}

export function parseCommand(text: string):
  | { name: 'help' }
  | { name: 'new' }
  | { name: 'cd'; path: string }
  | { name: 'mode'; mode?: 'text' | 'card' }
  | { name: 'oneshot'; mode: 'text' | 'card'; prompt: string }
  | { name: 'ws'; action?: string; workspaceName?: string }
  | { name: 'status' }
  | { name: 'stop' }
  | { name: 'sum'; count: number; person?: string }
  | { name: 'doc'; action: 'append' | 'sum'; rest: string }
  | { name: 'ps' }
  | { name: 'exit'; target?: string }
  | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return undefined;
  const [rawName, ...rest] = trimmed.slice(1).split(/\s+/);
  const name = rawName.toLowerCase();
  if (name === 'help') return { name: 'help' };
  if (name === 'new' || name === 'reset') return { name: 'new' };
  if (name === 'status') return { name: 'status' };
  if (name === 'stop') return { name: 'stop' };
  if (name === 'sum' || name === 'summary') return parseSumCommand(rest);
  if (name === 'doc') return parseDocCommand(rest);
  if (name === 'ps') return { name: 'ps' };
  if (name === 'exit' || name === 'quit') return { name: 'exit', target: rest[0] };
  if (name === 'cd') return { name: 'cd', path: rest.join(' ') };
  if (name === 'mode') {
    const mode = parseReplyMode(rest[0]);
    return { name: 'mode', mode };
  }
  if (name === 'card' || name === 'text') return { name: 'oneshot', mode: name, prompt: rest.join(' ') };
  if (name === 'ws') return { name: 'ws', action: rest[0], workspaceName: rest[1] };
  return undefined;
}

function parseDocCommand(rest: string[]): { name: 'doc'; action: 'append' | 'sum'; rest: string } | undefined {
  const action = rest[0]?.toLowerCase();
  if (action !== 'append' && action !== 'sum') return undefined;
  return { name: 'doc', action, rest: rest.slice(1).join(' ') };
}

function parseSumCommand(rest: string[]): { name: 'sum'; count: number; person?: string } {
  let count = 30;
  let person: string | undefined;
  for (const part of rest) {
    const numeric = Number.parseInt(part, 10);
    if (Number.isFinite(numeric) && numeric > 0) {
      count = Math.min(numeric, 100);
    } else if (part.trim()) {
      person = part.replace(/^@/, '');
    }
  }
  return { name: 'sum', count, person };
}

export function parseReplyMode(value: string | undefined): 'text' | 'card' | undefined {
  if (value === 'text' || value === 'card') return value;
  return undefined;
}

export function buildBatchPrompt(messages: IncomingMessage[]): string {
  if (messages.length === 1) return messages[0]?.text ?? '';
  return [
    `用户在飞书里连续发了 ${messages.length} 条消息，请把它们作为同一个请求处理。`,
    ...messages.map((message, index) => `\n[${index + 1}] ${message.text}`),
  ].join('\n');
}

function collectText(value: unknown): string {
  const chunks: string[] = [];
  visit(value);
  return chunks.join('\n');

  function visit(item: unknown): void {
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (!item || typeof item !== 'object') return;
    const record = item as Record<string, unknown>;
    if (typeof record.text === 'string') chunks.push(record.text);
    if (typeof record.content === 'string') chunks.push(record.content);
    for (const child of Object.values(record)) visit(child);
  }
}
