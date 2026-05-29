import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { APP_DIR, SESSIONS_PATH } from './paths.js';

export type ChatSession = {
  cwd: string;
  codexSessionId?: string;
  replyMode?: 'text' | 'card';
};

type SessionFile = Record<string, ChatSession>;

export class SessionStore {
  private sessions: SessionFile = {};
  private loaded = false;

  constructor(private readonly path = SESSIONS_PATH) {}

  async get(chatId: string, defaultCwd: string): Promise<ChatSession> {
    await this.load();
    this.sessions[chatId] ??= { cwd: defaultCwd };
    return this.sessions[chatId];
  }

  async set(chatId: string, session: ChatSession): Promise<void> {
    await this.load();
    this.sessions[chatId] = session;
    await this.flush();
  }

  async reset(chatId: string, defaultCwd: string): Promise<ChatSession> {
    await this.load();
    const previous = this.sessions[chatId];
    const session = { cwd: defaultCwd, replyMode: previous?.replyMode };
    await this.set(chatId, session);
    return session;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      this.sessions = JSON.parse(await readFile(this.path, 'utf8')) as SessionFile;
    } catch {
      this.sessions = {};
    }
    this.loaded = true;
  }

  private async flush(): Promise<void> {
    await mkdir(APP_DIR, { recursive: true, mode: 0o700 });
    await writeFile(this.path, `${JSON.stringify(this.sessions, null, 2)}\n`, { mode: 0o600 });
  }
}
