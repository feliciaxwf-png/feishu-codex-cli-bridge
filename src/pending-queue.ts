import type { IncomingMessage } from './message.js';

export type PendingBatch = {
  chatId: string;
  messages: IncomingMessage[];
  replyMode?: 'text' | 'card';
};

type PendingEntry = {
  messages: IncomingMessage[];
  timer?: NodeJS.Timeout;
  replyMode?: 'text' | 'card';
};

export class PendingQueue {
  private readonly entries = new Map<string, PendingEntry>();

  constructor(
    private readonly delayMs: number,
    private readonly onFlush: (batch: PendingBatch) => void,
  ) {}

  push(message: IncomingMessage, replyMode?: 'text' | 'card'): number {
    const entry = this.entries.get(message.chatId) ?? { messages: [] };
    if (entry.timer) clearTimeout(entry.timer);
    entry.messages.push(message);
    if (replyMode) entry.replyMode = replyMode;
    entry.timer = setTimeout(() => this.flush(message.chatId), this.delayMs);
    this.entries.set(message.chatId, entry);
    return entry.messages.length;
  }

  cancel(chatId: string): IncomingMessage[] {
    const entry = this.entries.get(chatId);
    if (!entry) return [];
    if (entry.timer) clearTimeout(entry.timer);
    this.entries.delete(chatId);
    return entry.messages;
  }

  private flush(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (!entry) return;
    this.entries.delete(chatId);
    this.onFlush({ chatId, messages: entry.messages, replyMode: entry.replyMode });
  }
}
