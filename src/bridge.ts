import { resolve } from 'node:path';
import type { BridgeConfig } from './config.js';
import { FeishuBot } from './feishu.js';
import { buildBatchPrompt, parseCommand, stripBotMention, type IncomingMessage } from './message.js';
import { runCodex, type RunningCodex } from './codex-runner.js';
import { SessionStore } from './session-store.js';
import { PendingQueue, type PendingBatch } from './pending-queue.js';
import {
  readProcesses,
  registerProcess,
  resolveProcess,
  sameAppProcesses,
  unregisterProcess,
  type ProcessEntry,
} from './runtime-registry.js';
import { WorkspaceStore } from './workspace-store.js';
import { MediaCache } from './media-cache.js';
import { runCard, type RunCardState } from './card.js';
import { readFeishuDocuments, resolveWritableDocx, type CloudDocument } from './doc-reader.js';

type ActiveRun = {
  run: RunningCodex;
  superseded: boolean;
};

export class Bridge {
  private readonly bot: FeishuBot;
  private readonly sessions = new SessionStore();
  private readonly workspaces = new WorkspaceStore();
  private readonly media: MediaCache;
  private readonly running = new Map<string, ActiveRun>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly pending: PendingQueue;
  private processEntry?: ProcessEntry;

  constructor(private readonly config: BridgeConfig) {
    this.bot = new FeishuBot(config);
    this.media = new MediaCache(this.bot);
    this.pending = new PendingQueue(Math.max(config.debounceMs, 2000), (batch) => {
      void this.runBatch(batch).catch((error) => console.error(error));
    });
  }

  async start(): Promise<void> {
    const others = await sameAppProcesses(this.config.appId);
    if (others.length > 0 && process.env.FEISHU_CODEX_ALLOW_MULTIPLE !== '1') {
      const running = others.map((entry) => `${entry.id}(pid ${entry.pid})`).join(', ');
      throw new Error(
        `Another bridge process is already registered for this Feishu app: ${running}. Stop it first, or set FEISHU_CODEX_ALLOW_MULTIPLE=1.`,
      );
    }
    this.processEntry = await registerProcess(this.config.appId);
    this.installCleanupHandlers();
    await this.bot.start((message) => this.handleMessage(message));
    console.log(`feishu-codex bridge is running (process ${this.processEntry.id}, pid ${process.pid})`);
  }

  private async handleMessage(message: IncomingMessage): Promise<void> {
    if (this.hasSeen(message.messageId)) return;
    if (this.shouldIgnore(message)) return;
    console.info('message received', {
      chatId: message.chatId,
      messageId: message.messageId,
      textChars: message.text.length,
      resources: message.resources.map((resource) => resource.type),
      replyTo: message.replyToMessageId,
    });

    const text = stripBotMention(message.text);
    const command = parseCommand(text);
    if (command) {
      this.pending.cancel(message.chatId);
      if (command.name === 'oneshot') {
        const prompt = command.prompt.trim();
        if (!prompt && message.resources.length === 0) {
          await this.bot.replyText(message.messageId, `用法：/${command.mode} <你的问题>`);
          return;
        }
        this.pending.push({ ...message, text: prompt || message.text }, command.mode);
        return;
      }
      await this.handleCommand(message, command);
      return;
    }

    if (this.looksLikeDocUpdateRequest(text)) {
      this.pending.cancel(message.chatId);
      await this.handleNaturalDocUpdate(message, text);
      return;
    }

    this.pending.push({ ...message, text });
  }

  private async runBatch(batch: PendingBatch): Promise<void> {
    const lastMessage = batch.messages.at(-1);
    if (!lastMessage) return;

    const active = this.running.get(batch.chatId);
    if (active) {
      active.superseded = true;
      active.run.stop();
      this.running.delete(batch.chatId);
    }

    const chatSession = await this.sessions.get(batch.chatId, this.config.defaultCwd);
    const replyMode = batch.replyMode ?? chatSession.replyMode ?? this.config.replyMode;
    const attachments = await this.resolveAttachments(batch);
    const quotedText = await this.resolveQuotes(batch.messages);
    const cloudDocs = await this.resolveCloudDocuments(batch.messages);
    const prompt = this.buildPrompt(batch.messages, attachments.files, quotedText, cloudDocs);
    const imagePaths = attachments.images.map((item) => item.path);
    console.info('batch resolved', {
      chatId: batch.chatId,
      messages: batch.messages.length,
      images: imagePaths.length,
      files: attachments.files.length,
      cloudDocs: cloudDocs.length,
    });
    const cardState: RunCardState = {
      status: 'running',
      cwd: chatSession.cwd,
      promptPreview: prompt.replace(/\s+/g, ' ').slice(0, 160),
      tools: [],
      color: this.config.cardColor,
    };
    const cardMessageId =
      replyMode === 'card' ? await this.trySendRunCard(lastMessage.messageId, cardState) : undefined;

    const run = runCodex({
      codexBin: this.config.codexBin,
      cwd: chatSession.cwd,
      prompt,
      sessionId: chatSession.codexSessionId,
      imagePaths,
      onEvent: async (event) => {
        if (event.type === 'warning') {
          console.warn(event.message);
        }
        if (event.type === 'error') {
          if (isNoisyCodexMessage(event.message)) return;
          console.warn(event.message);
          if (replyMode === 'card') {
            cardState.error = event.message;
            await this.tryUpdateRunCard(cardMessageId, cardState);
          }
        }
        if (event.type === 'tool') {
          cardState.tools.push(event.status ? `${event.name}:${event.status}` : event.name);
          if (replyMode === 'card') await this.tryUpdateRunCard(cardMessageId, cardState);
        }
      },
    });

    const activeRun: ActiveRun = { run, superseded: false };
    this.running.set(batch.chatId, activeRun);

    const ackTimer =
      this.config.ackDelayMs > 0
        ? setTimeout(() => {
            if (this.running.get(batch.chatId) === activeRun) {
              void this.bot.replyText(lastMessage.messageId, 'Codex 正在处理...');
            }
          }, this.config.ackDelayMs)
        : undefined;

    try {
      const result = await run.finished;
      if (activeRun.superseded) return;
      await this.sessions.set(batch.chatId, {
        cwd: chatSession.cwd,
        codexSessionId: result.sessionId ?? chatSession.codexSessionId,
      });
      const finalText = result.finalText || 'Codex 运行完成，但没有输出最终文本。';
      if (replyMode === 'card') {
        cardState.status = 'done';
        cardState.output = finalText;
      }
      if (replyMode !== 'card' || !(await this.tryUpdateRunCard(cardMessageId, cardState))) {
        await this.bot.replyText(lastMessage.messageId, finalText);
      }
    } catch (error) {
      if (!activeRun.superseded) {
        const message = error instanceof Error ? error.message : String(error);
        if (replyMode === 'card') {
          cardState.status = 'error';
          cardState.error = message;
        }
        if (replyMode !== 'card' || !(await this.tryUpdateRunCard(cardMessageId, cardState))) {
          await this.bot.replyText(lastMessage.messageId, message);
        }
      }
    } finally {
      if (ackTimer) clearTimeout(ackTimer);
      if (this.running.get(batch.chatId) === activeRun) this.running.delete(batch.chatId);
    }
  }

  private shouldIgnore(message: IncomingMessage): boolean {
    return (
      this.config.requireMentionInGroup &&
      message.chatType !== 'p2p' &&
      !message.mentionsBot
    );
  }

  private async handleCommand(
    message: IncomingMessage,
    command: NonNullable<ReturnType<typeof parseCommand>>,
  ): Promise<void> {
    if (command.name === 'help') {
      await this.bot.replyText(
        message.messageId,
        [
          '可用命令：',
          '/new 重置当前聊天的 Codex session',
          '/cd <path> 切换当前聊天工作目录并重置 session',
          '/mode 查看当前聊天回复模式',
          '/mode text 当前聊天默认使用普通文本回复',
          '/mode card 当前聊天默认使用卡片回复',
          '/text <prompt> 本条强制普通文本回复',
          '/card <prompt> 本条强制卡片回复',
          '/ws list 查看已保存工作空间',
          '/ws save <name> 保存当前工作目录',
          '/ws use <name> 切换到已保存工作空间',
          '/ws remove <name> 删除已保存工作空间',
          '/status 查看当前工作目录和 session',
          '/stop 停止当前运行',
          '/sum [N] 总结最近 N 条群聊消息，默认 30 条',
          '/sum @名字 [N] 尽量总结某个人最近 N 条观点',
          '/doc append <文档链接> <内容> 追加内容到飞书文档',
          '/doc sum <文档链接> [N] 总结最近 N 条消息并追加到文档',
          '/ps 查看本机运行中的 bridge 进程',
          '/exit 停止当前 bridge；/exit <id> 停止指定进程',
        ].join('\n'),
      );
      return;
    }

    if (command.name === 'new') {
      await this.sessions.reset(message.chatId, this.config.defaultCwd);
      await this.bot.replyText(message.messageId, '已重置当前聊天的 Codex session。');
      return;
    }

    if (command.name === 'cd') {
      if (!command.path) {
        await this.bot.replyText(message.messageId, '用法：/cd <path>');
        return;
      }
      const cwd = resolve(command.path);
      const session = await this.sessions.get(message.chatId, this.config.defaultCwd);
      await this.sessions.set(message.chatId, { cwd, replyMode: session.replyMode });
      await this.bot.replyText(message.messageId, `已切换工作目录并重置 session：${cwd}`);
      return;
    }

    if (command.name === 'status') {
      const session = await this.sessions.get(message.chatId, this.config.defaultCwd);
      await this.bot.replyText(
        message.messageId,
        `cwd: ${session.cwd}\nsession: ${session.codexSessionId ?? '(new)'}\nreplyMode: ${
          session.replyMode ?? this.config.replyMode
        }\nprocess: ${
          this.processEntry ? `${this.processEntry.id} / pid ${process.pid}` : `pid ${process.pid}`
        }`,
      );
      return;
    }

    if (command.name === 'mode') {
      const session = await this.sessions.get(message.chatId, this.config.defaultCwd);
      if (!command.mode) {
        await this.bot.replyText(
          message.messageId,
          `当前聊天回复模式：${session.replyMode ?? this.config.replyMode}\n用法：/mode text 或 /mode card`,
        );
        return;
      }
      await this.sessions.set(message.chatId, { ...session, replyMode: command.mode });
      await this.bot.replyText(message.messageId, `已切换当前聊天回复模式：${command.mode}`);
      return;
    }

    if (command.name === 'stop') {
      const active = this.running.get(message.chatId);
      if (!active) {
        await this.bot.replyText(message.messageId, '当前聊天没有正在运行的 Codex。');
        return;
      }
      active.superseded = true;
      active.run.stop();
      this.running.delete(message.chatId);
      await this.bot.replyText(message.messageId, '已请求停止当前 Codex 运行。');
      return;
    }

    if (command.name === 'sum') {
      await this.handleSummaryCommand(message, command);
      return;
    }

    if (command.name === 'doc') {
      await this.handleDocCommand(message, command);
      return;
    }

    if (command.name === 'ps') {
      const entries = await readProcesses();
      const lines = entries.map(
        (entry, index) =>
          `${index + 1}. ${entry.id} pid=${entry.pid} app=${entry.appId}${
            entry.pid === process.pid ? ' (current)' : ''
          } started=${entry.startedAt}`,
      );
      await this.bot.replyText(message.messageId, lines.length ? lines.join('\n') : '没有发现正在运行的 bridge 进程。');
      return;
    }

    if (command.name === 'exit') {
      const target = command.target;
      if (target) {
        const entry = await resolveProcess(target);
        if (!entry) {
          await this.bot.replyText(message.messageId, `未找到进程：${target}`);
          return;
        }
        try {
          process.kill(entry.pid, 'SIGTERM');
          await this.bot.replyText(message.messageId, `已请求停止 bridge ${entry.id} (pid ${entry.pid})。`);
        } catch (error) {
          await this.bot.replyText(message.messageId, error instanceof Error ? error.message : String(error));
        }
        return;
      }
      await this.bot.replyText(message.messageId, `正在停止当前 bridge ${this.processEntry?.id ?? ''}。`);
      setTimeout(() => process.exit(0), 300);
      return;
    }

    if (command.name === 'ws') {
      await this.handleWorkspaceCommand(message, command);
    }
  }

  private async handleDocCommand(
    message: IncomingMessage,
    command: Extract<NonNullable<ReturnType<typeof parseCommand>>, { name: 'doc' }>,
  ): Promise<void> {
    try {
      if (!command.rest.trim()) {
        await this.bot.replyText(
          message.messageId,
          '用法：/doc append <文档链接> <内容>\n或：/doc sum <文档链接> [N]',
        );
        return;
      }
      const doc = await resolveWritableDocx(this.bot, command.rest);
      if (!doc) {
        await this.bot.replyText(message.messageId, '没有找到可写入的飞书 docx/wiki 文档链接。');
        return;
      }
      if (command.action === 'append') {
        const content = removeFirstUrl(command.rest).trim();
        if (!content) {
          await this.bot.replyText(message.messageId, '用法：/doc append <文档链接> <内容>');
          return;
        }
        await this.appendToDoc(message, doc, content);
        return;
      }

      const count = parseTrailingCount(command.rest, 30);
      const content = await this.buildChatSummaryForDoc(message, count);
      if (!content) return;
      await this.appendToDoc(message, doc, content);
    } catch (error) {
      await this.bot.replyText(message.messageId, `文档更新失败：${formatDocWriteError(error)}`);
    }
  }

  private async handleNaturalDocUpdate(message: IncomingMessage, text: string): Promise<void> {
    try {
      const doc = await resolveWritableDocx(this.bot, text);
      if (!doc) {
        this.pending.push({ ...message, text });
        return;
      }
      await this.bot.replyText(message.messageId, '收到，我会直接通过飞书文档 API 更新，不走浏览器 WebBridge。');
      const content = await this.buildRequestedDocUpdate(message, text);
      if (!content) return;
      await this.appendToDoc(message, doc, content);
    } catch (error) {
      await this.bot.replyText(message.messageId, `文档更新失败：${formatDocWriteError(error)}`);
    }
  }

  private async buildRequestedDocUpdate(message: IncomingMessage, text: string): Promise<string | undefined> {
    const session = await this.sessions.get(message.chatId, this.config.defaultCwd);
    const quotedText = await this.resolveQuotes([message]);
    const docs = await this.resolveCloudDocuments([message]);
    const prompt = [
      '用户希望你更新飞书文档。请只输出应该追加进文档的正文内容，不要解释执行过程。',
      '重要：不要说需要浏览器、WebBridge、网页操作或无法直接写入。bridge 会负责调用飞书文档 API 写入。',
      '如果用户已经给出明确的新内容，请整理成适合文档的结构；如果用户要求基于文档或聊天调整，请基于可见上下文产出可追加内容。',
      '可以使用 Markdown 标题、列表和表格；如果用户要求表格形式，请输出标准 Markdown 表格。',
      '',
      quotedText.length > 0 ? `<quoted_messages>\n${quotedText.join('\n\n')}\n</quoted_messages>` : '',
      docs.length > 0
        ? `<feishu_cloud_documents>\n${docs
            .map(
              (doc, index) =>
                `[${index + 1}] ${doc.title ?? doc.token} (${doc.type})\nURL: ${doc.url}\n${trimDocContent(doc.content)}`,
            )
            .join('\n\n')}\n</feishu_cloud_documents>`
        : '',
      `<user_request>\n${text}\n</user_request>`,
    ]
      .filter(Boolean)
      .join('\n\n');
    const result = await this.runCodexOnce(message.chatId, session.cwd, prompt, session.codexSessionId);
    await this.sessions.set(message.chatId, {
      cwd: session.cwd,
      codexSessionId: result.sessionId ?? session.codexSessionId,
      replyMode: session.replyMode,
    });
    const finalText = result.finalText.trim();
    if (!finalText) {
      await this.bot.replyText(message.messageId, 'Codex 没有生成可写入文档的内容。');
      return undefined;
    }
    return finalText;
  }

  private async appendToDoc(
    message: IncomingMessage,
    doc: { documentId: string; title?: string },
    content: string,
  ): Promise<void> {
    const stamped = [
      `Codex 更新 ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
      '',
      content,
    ].join('\n');
    const result = await this.bot.appendDocxText(doc.documentId, stamped);
    await this.bot.replyText(
      message.messageId,
      `已更新文档：${result.title ?? doc.title ?? doc.documentId}\n追加段落：${result.blocksCreated}`,
    );
  }

  private async buildChatSummaryForDoc(message: IncomingMessage, count: number): Promise<string | undefined> {
    await this.bot.replyText(message.messageId, `正在读取最近 ${count} 条消息并生成文档更新内容...`);
    const rawHistory = await this.bot.listChatMessages(message.chatId, count + 10);
    const history = rawHistory
      .filter((item) => item.senderType !== 'app')
      .filter((item) => item.text.trim().length > 0)
      .slice(0, count)
      .reverse();
    if (history.length === 0) {
      await this.bot.replyText(message.messageId, '没有找到可写入文档的聊天消息。');
      return undefined;
    }
    const session = await this.sessions.get(message.chatId, this.config.defaultCwd);
    const prompt = [
      '请基于以下飞书群聊记录，整理一段适合追加到协作文档的更新内容。',
      '要求：中文；结构清晰；保留关键观点、决定、待办、分歧；不要提及你无法写入文档。',
      '可以使用 Markdown 标题、列表和表格；如果适合表格，请输出标准 Markdown 表格。',
      '',
      '<chat_history>',
      ...history.map((item, index) => {
        const sender = item.senderName ?? item.senderId ?? 'unknown';
        const time = item.createTime ? new Date(Number(item.createTime)).toLocaleString('zh-CN') : '';
        return `[${index + 1}] ${time} ${sender}: ${item.text}`;
      }),
      '</chat_history>',
    ].join('\n');
    const result = await this.runCodexOnce(message.chatId, session.cwd, prompt, session.codexSessionId);
    await this.sessions.set(message.chatId, {
      cwd: session.cwd,
      codexSessionId: result.sessionId ?? session.codexSessionId,
      replyMode: session.replyMode,
    });
    return result.finalText.trim();
  }

  private async runCodexOnce(
    chatId: string,
    cwd: string,
    prompt: string,
    sessionId?: string,
  ): Promise<{ finalText: string; sessionId?: string }> {
    const active = this.running.get(chatId);
    if (active) {
      active.superseded = true;
      active.run.stop();
      this.running.delete(chatId);
    }
    const run = runCodex({
      codexBin: this.config.codexBin,
      cwd,
      prompt,
      sessionId,
      onEvent: async (event) => {
        if (event.type === 'warning') console.warn(event.message);
        if (event.type === 'error' && !isNoisyCodexMessage(event.message)) console.warn(event.message);
      },
    });
    const activeRun: ActiveRun = { run, superseded: false };
    this.running.set(chatId, activeRun);
    try {
      return await run.finished;
    } finally {
      if (this.running.get(chatId) === activeRun) this.running.delete(chatId);
    }
  }

  private looksLikeDocUpdateRequest(text: string): boolean {
    if (!/https?:\/\/[^\s)>\]"]+\/(?:docx|wiki)\//.test(text)) return false;
    return /(更新|写入|追加|同步|记录到|整理到|改到|修改|替换|补充|插入|放进|写进).{0,12}(文档|飞书|doc|docx)|(?:文档|飞书|doc|docx).{0,12}(更新|写入|追加|同步|修改|替换|补充|插入)/i.test(
      text,
    );
  }

  private async handleSummaryCommand(
    message: IncomingMessage,
    command: Extract<NonNullable<ReturnType<typeof parseCommand>>, { name: 'sum' }>,
  ): Promise<void> {
    const rawHistory = await this.bot.listChatMessages(message.chatId, Math.max(command.count + 10, command.count));
    const history = rawHistory
      .filter((item) => item.senderType !== 'app')
      .filter((item) => item.text.trim().length > 0)
      .filter((item) => {
        if (!command.person) return true;
        return (item.senderName ?? item.senderId ?? '').includes(command.person);
      })
      .slice(0, command.count)
      .reverse();

    if (history.length === 0) {
      await this.bot.replyText(
        message.messageId,
        command.person ? `没有找到 ${command.person} 的可总结消息。` : '没有找到可总结的群聊消息。',
      );
      return;
    }

    const prompt = [
      command.person
        ? `请总结群成员 ${command.person} 在以下群聊记录中的核心观点、态度、依据和可能的未尽之意。`
        : '请总结以下群聊讨论内容，提炼共识、分歧、关键观点、待办事项和可以继续追问的问题。',
      '',
      '<chat_history>',
      ...history.map((item, index) => {
        const sender = item.senderName ?? item.senderId ?? 'unknown';
        const time = item.createTime ? new Date(Number(item.createTime)).toLocaleString('zh-CN') : '';
        return `[${index + 1}] ${time} ${sender}: ${item.text}`;
      }),
      '</chat_history>',
    ].join('\n');

    this.pending.push({ ...message, text: prompt, resources: [] });
    await this.bot.replyText(message.messageId, `正在总结最近 ${history.length} 条消息...`);
  }

  private async resolveAttachments(batch: PendingBatch): Promise<{
    images: Array<{ path: string }>;
    files: Array<{ path: string; originalName?: string; kind: string }>;
  }> {
    const items = batch.messages.flatMap((message) =>
      message.resources.map((resource) => ({ messageId: message.messageId, resource })),
    );
    const attachments = await this.media.resolve(batch.chatId, items);
    return {
      images: attachments.filter((item) => item.kind === 'image').map((item) => ({ path: item.path })),
      files: attachments
        .filter((item) => item.kind !== 'image')
        .map((item) => ({ path: item.path, originalName: item.originalName, kind: item.kind })),
    };
  }

  private async resolveQuotes(messages: IncomingMessage[]): Promise<string[]> {
    const ids = [...new Set(messages.map((message) => message.replyToMessageId).filter((id): id is string => Boolean(id)))];
    const results: string[] = [];
    for (const id of ids) {
      try {
        const text = await this.bot.getMessageText(id);
        if (text) results.push(`引用消息 ${id}：\n${text}`);
      } catch (error) {
        console.warn(error);
      }
    }
    return results;
  }

  private async resolveCloudDocuments(messages: IncomingMessage[]): Promise<CloudDocument[]> {
    const text = messages.map((message) => message.text).join('\n');
    const docs = await readFeishuDocuments(this.bot, text);
    for (const doc of docs) {
      console.info('cloud doc resolved', {
        type: doc.type,
        token: doc.token,
        title: doc.title,
        chars: doc.content.length,
      });
    }
    return docs;
  }

  private buildPrompt(
    messages: IncomingMessage[],
    files: Array<{ path: string; originalName?: string; kind: string }>,
    quotes: string[],
    cloudDocs: CloudDocument[],
  ): string {
    const blocks = [];
    if (quotes.length > 0) blocks.push(`<quoted_messages>\n${quotes.join('\n\n')}\n</quoted_messages>`);
    if (cloudDocs.length > 0) {
      blocks.push(
        `<feishu_cloud_documents>\n${cloudDocs
          .map(
            (doc, index) =>
              `[${index + 1}] ${doc.title ?? doc.token} (${doc.type})\nURL: ${doc.url}\n${trimDocContent(doc.content)}`,
          )
          .join('\n\n')}\n</feishu_cloud_documents>`,
      );
    }
    if (files.length > 0) {
      blocks.push(
        `<attachments>\n${files
          .map((file) => `- ${file.kind}: ${file.originalName ?? 'file'} -> ${file.path}`)
          .join('\n')}\n</attachments>`,
      );
    }
    const imageCount = messages.reduce(
      (count, message) => count + message.resources.filter((resource) => resource.type === 'image').length,
      0,
    );
    if (imageCount > 0) {
      blocks.push(`<images>\n本轮消息包含 ${imageCount} 张图片，已作为 Codex image input 附加。\n</images>`);
    }
    blocks.push(buildBatchPrompt(messages));
    return blocks.join('\n\n');
  }

  private async trySendRunCard(replyToMessageId: string, state: RunCardState): Promise<string | undefined> {
    try {
      return await this.bot.replyCard(replyToMessageId, runCard(state));
    } catch (error) {
      console.warn(error);
      return undefined;
    }
  }

  private async tryUpdateRunCard(messageId: string | undefined, state: RunCardState): Promise<boolean> {
    if (!messageId) return false;
    try {
      await this.bot.updateCard(messageId, runCard(state));
      return true;
    } catch (error) {
      console.warn(error);
      return false;
    }
  }

  private async handleWorkspaceCommand(
    message: IncomingMessage,
    command: Extract<NonNullable<ReturnType<typeof parseCommand>>, { name: 'ws' }>,
  ): Promise<void> {
    const action = command.action ?? 'list';
    if (action === 'list') {
      const named = await this.workspaces.list();
      const lines = Object.entries(named).map(([name, cwd]) => `${name}: ${cwd}`);
      await this.bot.replyText(message.messageId, lines.length ? lines.join('\n') : '还没有保存工作空间。');
      return;
    }
    if (action === 'save') {
      if (!command.workspaceName) {
        await this.bot.replyText(message.messageId, '用法：/ws save <name>');
        return;
      }
      const session = await this.sessions.get(message.chatId, this.config.defaultCwd);
      await this.workspaces.save(command.workspaceName, session.cwd);
      await this.bot.replyText(message.messageId, `已保存工作空间：${command.workspaceName} -> ${session.cwd}`);
      return;
    }
    if (action === 'use') {
      if (!command.workspaceName) {
        await this.bot.replyText(message.messageId, '用法：/ws use <name>');
        return;
      }
      const cwd = await this.workspaces.get(command.workspaceName);
      if (!cwd) {
        await this.bot.replyText(message.messageId, `未找到工作空间：${command.workspaceName}`);
        return;
      }
      const session = await this.sessions.get(message.chatId, this.config.defaultCwd);
      await this.sessions.set(message.chatId, { cwd, replyMode: session.replyMode });
      await this.bot.replyText(message.messageId, `已切换工作空间：${command.workspaceName} -> ${cwd}`);
      return;
    }
    if (action === 'remove') {
      if (!command.workspaceName) {
        await this.bot.replyText(message.messageId, '用法：/ws remove <name>');
        return;
      }
      const removed = await this.workspaces.remove(command.workspaceName);
      await this.bot.replyText(
        message.messageId,
        removed ? `已删除工作空间：${command.workspaceName}` : `未找到工作空间：${command.workspaceName}`,
      );
      return;
    }
    await this.bot.replyText(message.messageId, '用法：/ws [list|save <name>|use <name>|remove <name>]');
  }

  private hasSeen(messageId: string): boolean {
    const now = Date.now();
    for (const [id, seenAt] of this.seenMessageIds) {
      if (now - seenAt > 10 * 60_000) this.seenMessageIds.delete(id);
    }
    if (this.seenMessageIds.has(messageId)) return true;
    this.seenMessageIds.set(messageId, now);
    return false;
  }

  private installCleanupHandlers(): void {
    const entry = this.processEntry;
    if (!entry) return;
    const cleanup = () => {
      void unregisterProcess(entry.id);
    };
    process.once('beforeExit', cleanup);
    process.once('SIGINT', () => {
      cleanup();
      process.exit(130);
    });
    process.once('SIGTERM', () => {
      cleanup();
      process.exit(143);
    });
  }
}

function isNoisyCodexMessage(message: string): boolean {
  return /\bWARN(?:ING)?\b/.test(message) || message.startsWith('Reading additional input from stdin');
}

function trimDocContent(content: string): string {
  return content.length > 30000 ? `${content.slice(0, 30000)}\n\n[文档过长，已截断]` : content;
}

function removeFirstUrl(text: string): string {
  return text.replace(/https?:\/\/[^\s)>\]"]+/, '');
}

function parseTrailingCount(text: string, fallback: number): number {
  const match = text.trim().match(/\s(\d{1,3})$/);
  if (!match?.[1]) return fallback;
  const count = Number.parseInt(match[1], 10);
  return Number.isFinite(count) ? Math.min(Math.max(count, 1), 100) : fallback;
}

function formatDocWriteError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { response?: { status?: number; data?: unknown } })?.response?.status;
  const data = (error as { response?: { data?: unknown } })?.response?.data;
  const details = data ? `\n接口返回：${JSON.stringify(data)}` : '';
  if (status === 403 || /status code 403/.test(message)) {
    return [
      '403，无权编辑这篇文档。',
      '请确认：',
      '1. 飞书开放平台里已给 App 开通“创建及编辑新版文档”权限，并发布/生效；',
      '2. 这篇文档已经分享给机器人/App，且权限是“可编辑”，不是只读；',
      '3. 如果是 wiki 链接，wiki 页面背后的 docx 文档也允许该机器人编辑。',
      details,
    ]
      .filter(Boolean)
      .join('\n');
  }
  return `${message}${details}`;
}
