import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MEDIA_DIR } from './paths.js';
import type { FeishuBot } from './feishu.js';
import type { MessageResource } from './message.js';

export type LocalAttachment = {
  path: string;
  kind: MessageResource['type'];
  originalName?: string;
};

export class MediaCache {
  constructor(private readonly bot: FeishuBot) {}

  async resolve(chatId: string, items: Array<{ messageId: string; resource: MessageResource }>): Promise<LocalAttachment[]> {
    if (items.length === 0) return [];
    const dir = join(MEDIA_DIR, sanitize(chatId));
    await mkdir(dir, { recursive: true });

    const results: LocalAttachment[] = [];
    for (const item of items) {
      if (item.resource.type === 'sticker') continue;
      try {
        const path = join(dir, fileNameFor(item.resource));
        try {
          await stat(path);
        } catch {
          await this.bot.downloadMessageResource(item.messageId, item.resource, path);
        }
        results.push({ path, kind: item.resource.type, originalName: item.resource.fileName });
      } catch (error) {
        console.warn('failed to download message resource', {
          messageId: item.messageId,
          type: item.resource.type,
          fileKey: item.resource.fileKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }
}

function fileNameFor(resource: MessageResource): string {
  const id = sanitize(resource.fileKey);
  if (resource.fileName) return `${id}-${sanitize(resource.fileName)}`;
  if (resource.type === 'image') return `${id}.png`;
  if (resource.type === 'video') return `${id}.mp4`;
  if (resource.type === 'audio') return `${id}.ogg`;
  return `${id}.bin`;
}

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}
