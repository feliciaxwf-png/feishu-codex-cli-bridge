import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { APP_DIR, CONFIG_PATH } from './paths.js';

export type BridgeConfig = {
  appId: string;
  appSecret: string;
  codexBin: string;
  defaultCwd: string;
  requireMentionInGroup: boolean;
  ackDelayMs: number;
  debounceMs: number;
  replyMode: 'text' | 'card';
  cardColor: string;
};

const DEFAULT_CODEX_BIN = 'codex';

export async function loadConfig(configPath = CONFIG_PATH): Promise<BridgeConfig> {
  let fileConfig: Partial<BridgeConfig> = {};
  try {
    fileConfig = JSON.parse(await readFile(configPath, 'utf8')) as Partial<BridgeConfig>;
  } catch {
    fileConfig = {};
  }

  const appId = process.env.FEISHU_APP_ID ?? fileConfig.appId;
  const appSecret = process.env.FEISHU_APP_SECRET ?? fileConfig.appSecret;

  if (!appId || !appSecret) {
    throw new Error(
      `Missing Feishu credentials. Set FEISHU_APP_ID/FEISHU_APP_SECRET or run "feishu-codex init".`,
    );
  }

  return {
    appId,
    appSecret,
    codexBin: process.env.CODEX_BIN ?? fileConfig.codexBin ?? DEFAULT_CODEX_BIN,
    defaultCwd: process.env.CODEX_CWD ?? fileConfig.defaultCwd ?? process.cwd(),
    requireMentionInGroup: fileConfig.requireMentionInGroup ?? true,
    ackDelayMs: Number(process.env.FEISHU_CODEX_ACK_DELAY_MS ?? fileConfig.ackDelayMs ?? 0),
    debounceMs: Number(process.env.FEISHU_CODEX_DEBOUNCE_MS ?? fileConfig.debounceMs ?? 2000),
    replyMode: normalizeReplyMode(process.env.FEISHU_CODEX_REPLY_MODE ?? fileConfig.replyMode),
    cardColor: process.env.FEISHU_CODEX_CARD_COLOR ?? fileConfig.cardColor ?? 'blue',
  };
}

export async function saveConfig(config: BridgeConfig, configPath = CONFIG_PATH): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function normalizeReplyMode(value: unknown): BridgeConfig['replyMode'] {
  return value === 'card' ? 'card' : 'text';
}
