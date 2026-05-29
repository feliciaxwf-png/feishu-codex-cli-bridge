import * as lark from '@larksuiteoapi/node-sdk';
import { randomUUID } from 'node:crypto';
import type { BridgeConfig } from './config.js';
import { parseTextContent, type IncomingMessage, type MessageResource } from './message.js';

type LarkClient = any;

type BotIdentity = {
  openId: string;
  name?: string;
};

export class FeishuBot {
  private readonly client: LarkClient;

  constructor(private readonly config: BridgeConfig) {
    this.client = new lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      appType: lark.AppType.SelfBuild,
      domain: lark.Domain.Feishu,
    });
  }

  async getBotIdentity(): Promise<BotIdentity | undefined> {
    try {
      const result = await this.client.request({
        url: '/open-apis/bot/v3/info',
        method: 'GET',
      });
      const bot = result?.bot;
      if (typeof bot?.open_id === 'string') {
        return { openId: bot.open_id, name: bot.app_name };
      }
    } catch (error) {
      console.warn('failed to fetch bot identity', error);
    }
    return undefined;
  }

  async start(onMessage: (message: IncomingMessage) => Promise<void>): Promise<void> {
    const botIdentity = await this.getBotIdentity();
    const dispatcher = new lark.EventDispatcher({})
      .register({
        'im.message.receive_v1': async (event: any) => {
          const message = normalizeIncomingMessage(event, botIdentity);
          if (!message) return;
          await onMessage(message);
        },
      });

    const wsClient = new lark.WSClient({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      domain: lark.Domain.Feishu,
    });

    await wsClient.start({ eventDispatcher: dispatcher });
    if (botIdentity) {
      console.info('bot identity', { openId: botIdentity.openId, name: botIdentity.name });
    }
  }

  async replyText(messageId: string, text: string): Promise<void> {
    const content = JSON.stringify({ text: text || '(empty)' });
    await this.client.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content,
      },
    });
  }

  async replyCard(messageId: string, card: object): Promise<string | undefined> {
    const result = await this.client.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    return result?.data?.message_id;
  }

  async updateCard(messageId: string, card: object): Promise<void> {
    await this.client.im.v1.message.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(card),
      },
    });
  }

  async getMessageText(messageId: string): Promise<string | undefined> {
    const result = await this.client.im.v1.message.get({
      path: { message_id: messageId },
    });
    const content = result?.data?.message?.body?.content;
    return parseTextContent(content);
  }

  async listChatMessages(chatId: string, count: number): Promise<
    Array<{
      messageId?: string;
      senderName?: string;
      senderId?: string;
      senderType?: string;
      msgType?: string;
      createTime?: string;
      text: string;
    }>
  > {
    const result = await this.client.im.v1.message.list({
      params: {
        container_id_type: 'chat',
        container_id: chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: Math.min(Math.max(count, 1), 100),
      },
    });
    const items = result?.data?.items ?? [];
    return items.map((item: any) => ({
      messageId: item.message_id,
      senderName: item.sender?.sender_name,
      senderId: item.sender?.id,
      senderType: item.sender?.sender_type,
      msgType: item.msg_type,
      createTime: item.create_time,
      text: parseTextContent(item.body?.content),
    }));
  }

  async downloadMessageResource(messageId: string, resource: MessageResource, filePath: string): Promise<void> {
    const result = await this.client.im.v1.messageResource.get({
      params: { type: resource.type },
      path: { message_id: messageId, file_key: resource.fileKey },
    });
    await result.writeFile(filePath);
  }

  async readDocxRawContent(documentId: string): Promise<{ title?: string; content: string }> {
    const [meta, raw] = await Promise.all([
      this.client.docx.v1.document.get({
        path: { document_id: documentId },
      }),
      this.client.docx.v1.document.rawContent({
        path: { document_id: documentId },
      }),
    ]);
    return {
      title: meta?.data?.document?.title,
      content: raw?.data?.content ?? '',
    };
  }

  async appendDocxText(documentId: string, text: string): Promise<{ title?: string; blocksCreated: number }> {
    const [meta, index] = await Promise.all([
      this.client.docx.v1.document.get({
        path: { document_id: documentId },
      }),
      this.countDocxRootChildren(documentId),
    ]);
    const converted = await this.convertMarkdownToBlocks(text);
    if (converted.firstLevelBlockIds.length > 0 && converted.blocks.length > 0) {
      try {
        await this.client.docx.v1.documentBlockDescendant.create({
          path: { document_id: documentId, block_id: documentId },
          data: {
            index,
            children_id: converted.firstLevelBlockIds,
            descendants: converted.blocks,
          },
        });
        return {
          title: meta?.data?.document?.title,
          blocksCreated: converted.firstLevelBlockIds.length,
        };
      } catch (error) {
        console.warn('failed to create converted docx blocks, falling back to text blocks', error);
      }
    }
    const manual = buildManualMarkdownBlocks(text);
    if (manual.firstLevelBlockIds.length > 0 && manual.blocks.length > 0) {
      const payload = {
        path: { document_id: documentId, block_id: documentId },
        data: {
          index,
          children_id: manual.firstLevelBlockIds,
          descendants: manual.blocks,
        },
      };
      try {
        await this.client.docx.v1.documentBlockDescendant.create(payload);
      } catch (error) {
        console.error('manual docx descendant payload failed', summarizeDescendantPayload(payload.data));
        throw error;
      }
      return {
        title: meta?.data?.document?.title,
        blocksCreated: manual.firstLevelBlockIds.length,
      };
    }
    const paragraphs = splitDocxParagraphs(text);
    if (paragraphs.length === 0) throw new Error('没有可写入文档的内容。');
    await this.client.docx.v1.documentBlockChildren.create({
      path: { document_id: documentId, block_id: documentId },
      data: {
        index,
        children: paragraphs.map((paragraph) => ({
          block_type: 2,
          text: {
            elements: [{ text_run: { content: paragraph } }],
          },
        })),
      },
    });
    return {
      title: meta?.data?.document?.title,
      blocksCreated: paragraphs.length,
    };
  }

  private async countDocxRootChildren(documentId: string): Promise<number> {
    let count = 0;
    let pageToken: string | undefined;
    do {
      const result = await this.client.docx.v1.documentBlockChildren.get({
        path: { document_id: documentId, block_id: documentId },
        params: { page_size: 500, page_token: pageToken },
      });
      count += result?.data?.items?.length ?? 0;
      pageToken = result?.data?.has_more ? result?.data?.page_token : undefined;
    } while (pageToken);
    return count;
  }

  private async convertMarkdownToBlocks(text: string): Promise<{ firstLevelBlockIds: string[]; blocks: any[] }> {
    try {
      const result = await this.client.docx.v1.document.convert({
        data: {
          content_type: 'markdown',
          content: text,
        },
      });
      const firstLevelBlockIds = (result?.data?.first_level_block_ids ?? []).filter(
        (id: unknown): id is string => typeof id === 'string' && id.length > 0,
      );
      const rawBlocks = (result?.data?.blocks ?? []).filter(
        (block: unknown): block is Record<string, unknown> => Boolean(block) && typeof block === 'object',
      );
      const blocks = sanitizeConvertedBlocks(rawBlocks, firstLevelBlockIds);
      return { firstLevelBlockIds, blocks };
    } catch (error) {
      console.warn('failed to convert markdown to docx blocks, falling back to text blocks', error);
      return { firstLevelBlockIds: [], blocks: [] };
    }
  }

  async resolveWikiNode(token: string): Promise<{ objToken?: string; objType?: string; title?: string }> {
    const result = await this.client.wiki.v2.space.getNode({
      params: { token },
    });
    const node = result?.data?.node;
    return {
      objToken: node?.obj_token,
      objType: node?.obj_type,
      title: node?.title,
    };
  }
}

function sanitizeConvertedBlocks(blocks: Array<Record<string, unknown>>, firstLevelBlockIds: string[]): any[] {
  const byId = new Map(
    blocks
      .filter((block) => typeof block.block_id === 'string')
      .map((block) => [block.block_id as string, block]),
  );
  const reachable = new Set<string>();
  const visit = (id: string) => {
    if (reachable.has(id)) return;
    const block = byId.get(id);
    if (!block) return;
    reachable.add(id);
    const children = Array.isArray(block.children) ? block.children : [];
    for (const child of children) {
      if (typeof child === 'string') visit(child);
    }
  };
  for (const id of firstLevelBlockIds) visit(id);

  return blocks
    .filter((block) => typeof block.block_id === 'string' && reachable.has(block.block_id))
    .map((block) => {
      const { parent_id: _parentId, ...rest } = block;
      if (isRecord(rest.table)) {
        const table = { ...rest.table };
        delete table.cells;
        if (isRecord(table.property)) {
          const { merge_info: _mergeInfo, ...property } = table.property;
          table.property = property;
        }
        rest.table = table;
      }
      return rest;
    });
}

function buildManualMarkdownBlocks(text: string): { firstLevelBlockIds: string[]; blocks: any[] } {
  const blocks: any[] = [];
  const firstLevelBlockIds: string[] = [];
  const id = () => randomUUID();
  const addTextBlock = (content: string) => {
    const trimmed = content.replace(/^#{1,6}\s+/, '').trim();
    if (!trimmed) return;
    const blockId = id();
    firstLevelBlockIds.push(blockId);
    blocks.push(textBlock(blockId, trimmed));
  };

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let paragraph: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const table = parseMarkdownTableAt(lines, i);
    if (table) {
      addTextBlock(paragraph.join('\n'));
      paragraph = [];
      const tableBlocks = buildTableBlocks(table.rows, id);
      firstLevelBlockIds.push(tableBlocks.tableId);
      blocks.push(...tableBlocks.blocks);
      i = table.endIndex;
      continue;
    }
    if (lines[i].trim()) {
      paragraph.push(lines[i]);
    } else {
      addTextBlock(paragraph.join('\n'));
      paragraph = [];
    }
  }
  addTextBlock(paragraph.join('\n'));
  return { firstLevelBlockIds, blocks };
}

function parseMarkdownTableAt(lines: string[], index: number): { rows: string[][]; endIndex: number } | undefined {
  const header = parseMarkdownTableRow(lines[index]);
  const separator = parseMarkdownTableRow(lines[index + 1]);
  if (!header || !separator || !separator.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))) return undefined;
  const rows = [header];
  let endIndex = index + 1;
  for (let i = index + 2; i < lines.length; i += 1) {
    const row = parseMarkdownTableRow(lines[i]);
    if (!row) break;
    rows.push(row);
    endIndex = i;
  }
  const width = Math.max(...rows.map((row) => row.length));
  return { rows: rows.map((row) => [...row, ...Array(Math.max(width - row.length, 0)).fill('')]), endIndex };
}

function parseMarkdownTableRow(line: string | undefined): string[] | undefined {
  if (!line || !line.includes('|')) return undefined;
  const trimmed = line.trim();
  const body = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = body.split('|').map((cell) => cell.trim());
  return cells.length >= 2 ? cells : undefined;
}

function buildTableBlocks(rows: string[][], id: () => string): { tableId: string; blocks: any[] } {
  const tableId = id();
  const rowSize = rows.length;
  const columnSize = Math.max(...rows.map((row) => row.length));
  const cellIds: string[] = [];
  const blocks: any[] = [];
  for (let row = 0; row < rowSize; row += 1) {
    for (let column = 0; column < columnSize; column += 1) {
      const cellId = id();
      const textId = id();
      cellIds.push(cellId);
      blocks.push({
        block_id: cellId,
        block_type: 32,
        children: [textId],
        table_cell: {},
      });
      blocks.push(textBlock(textId, rows[row]?.[column] ?? ''));
    }
  }
  blocks.unshift({
    block_id: tableId,
    block_type: 31,
    children: cellIds,
    table: {
      property: {
        row_size: rowSize,
        column_size: columnSize,
      },
    },
  });
  return { tableId, blocks };
}

function textBlock(blockId: string, content: string): any {
  return {
    block_id: blockId,
    block_type: 2,
    children: [],
    text: {
      elements: [
        {
          text_run: {
            content: content || ' ',
          },
        },
      ],
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function summarizeDescendantPayload(data: { children_id: string[]; descendants: any[]; index: number }): string {
  return JSON.stringify({
    index: data.index,
    children_id: data.children_id,
    descendants: data.descendants.map((block) => ({
      block_id: block.block_id,
      block_type: block.block_type,
      children: block.children,
      keys: Object.keys(block),
      table: block.table,
      table_cell: block.table_cell,
      text: block.text
        ? {
            elements: block.text.elements?.map((element: any) => ({
              text_run: { content: element.text_run?.content?.slice(0, 80) ?? '' },
            })),
          }
        : undefined,
    })),
  });
}

function splitDocxParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}|\n(?=(?:#{1,6}\s|[-*]\s|\d+\.\s))/)
    .map((part) => part.replace(/^#{1,6}\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 80);
}

function normalizeIncomingMessage(event: any, botIdentity?: BotIdentity): IncomingMessage | undefined {
  const message = event?.event?.message ?? event?.message;
  if (!message) return undefined;
  const supportedTypes = new Set(['text', 'post', 'image', 'file', 'audio', 'media', 'video']);
  if (message.message_type && !supportedTypes.has(message.message_type)) return undefined;

  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const mentionsBot = isMentioningBot(mentions, botIdentity);
  const text = parseTextContent(message.content);
  const resources = parseResources(message.message_type, message.content);
  if (!text && resources.length === 0) return undefined;

  return {
    messageId: String(message.message_id),
    chatId: String(message.chat_id),
    chatType: String(message.chat_type ?? ''),
    text,
    mentionsBot,
    senderId: message.sender?.id,
    replyToMessageId: message.parent_id,
    threadId: message.thread_id,
    resources,
  };
}

function isMentioningBot(mentions: any[], botIdentity?: BotIdentity): boolean {
  if (!botIdentity?.openId) return false;
  return mentions.some((mention) => {
    const candidates = [
      mention?.id?.open_id,
      mention?.id?.openId,
      mention?.id?.user_id,
      mention?.id?.union_id,
      mention?.id,
      mention?.open_id,
      mention?.openId,
      mention?.user_id,
      mention?.userId,
      mention?.tenant_key,
    ].filter(Boolean);
    return candidates.includes(botIdentity.openId);
  });
}

function parseResources(messageType: string | undefined, content: string | undefined): MessageResource[] {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = content ? (JSON.parse(content) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }

  if (messageType === 'image') {
    const imageKey = firstStringField(parsed, ['image_key', 'file_key']);
    return imageKey ? [{ type: 'image', fileKey: imageKey }] : [];
  }
  if (messageType === 'post') {
    return collectResources(parsed);
  }
  if (messageType === 'file') {
    const fileKey = stringField(parsed, 'file_key');
    return fileKey ? [{ type: 'file', fileKey, fileName: stringField(parsed, 'file_name') }] : [];
  }
  if (messageType === 'audio' || messageType === 'media') {
    const fileKey = stringField(parsed, 'file_key');
    return fileKey ? [{ type: 'audio', fileKey, fileName: stringField(parsed, 'file_name') }] : [];
  }
  if (messageType === 'video') {
    const fileKey = stringField(parsed, 'file_key');
    return fileKey ? [{ type: 'video', fileKey, fileName: stringField(parsed, 'file_name') }] : [];
  }
  return [];
}

function collectResources(value: unknown): MessageResource[] {
  const results: MessageResource[] = [];
  visit(value);
  return results;

  function visit(item: unknown): void {
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (!item || typeof item !== 'object') return;
    const record = item as Record<string, unknown>;
    const imageKey = firstStringField(record, ['image_key', 'file_key']);
    const tag = stringField(record, 'tag');
    if (imageKey && (tag === 'img' || tag === 'image' || stringField(record, 'image_key'))) {
      results.push({ type: 'image', fileKey: imageKey });
    }
    for (const child of Object.values(record)) visit(child);
  }
}

function firstStringField(value: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const item = stringField(value, key);
    if (item) return item;
  }
  return undefined;
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const item = value[key];
  return typeof item === 'string' && item ? item : undefined;
}
