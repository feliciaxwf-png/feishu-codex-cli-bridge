import { homedir } from 'node:os';
import { join } from 'node:path';

export const APP_DIR = join(homedir(), '.feishu-codex-cli-bridge');
export const CONFIG_PATH = join(APP_DIR, 'config.json');
export const SESSIONS_PATH = join(APP_DIR, 'sessions.json');
export const PROCESSES_PATH = join(APP_DIR, 'processes.json');
export const WORKSPACES_PATH = join(APP_DIR, 'workspaces.json');
export const MEDIA_DIR = join(APP_DIR, 'media');
