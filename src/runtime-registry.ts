import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PROCESSES_PATH } from './paths.js';

export type ProcessEntry = {
  id: string;
  pid: number;
  appId: string;
  startedAt: string;
};

type RegistryFile = {
  entries?: ProcessEntry[];
};

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readProcesses(path = PROCESSES_PATH): Promise<ProcessEntry[]> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as RegistryFile;
    return (parsed.entries ?? []).filter(isProcessEntry).filter((entry) => isAlive(entry.pid));
  } catch {
    return [];
  }
}

export async function sameAppProcesses(appId: string, path = PROCESSES_PATH): Promise<ProcessEntry[]> {
  return (await readProcesses(path)).filter((entry) => entry.appId === appId && entry.pid !== process.pid);
}

export async function resolveProcess(target: string, path = PROCESSES_PATH): Promise<ProcessEntry | undefined> {
  const entries = await readProcesses(path);
  const byId = entries.find((entry) => entry.id === target);
  if (byId) return byId;
  const index = Number.parseInt(target, 10);
  if (Number.isInteger(index) && index >= 1 && index <= entries.length) return entries[index - 1];
  return undefined;
}

export async function registerProcess(appId: string, path = PROCESSES_PATH): Promise<ProcessEntry> {
  const entries = await readProcesses(path);
  const entry: ProcessEntry = {
    id: randomBytes(2).toString('hex'),
    pid: process.pid,
    appId,
    startedAt: new Date().toISOString(),
  };
  await writeProcesses([...entries.filter((item) => item.pid !== process.pid), entry], path);
  return entry;
}

export async function unregisterProcess(id: string, path = PROCESSES_PATH): Promise<void> {
  const entries = (await readProcesses(path)).filter((entry) => entry.id !== id);
  await writeProcesses(entries, path);
}

async function writeProcesses(entries: ProcessEntry[], path: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(tmp, `${JSON.stringify({ entries }, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

function isProcessEntry(value: unknown): value is ProcessEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.pid === 'number' &&
    typeof entry.appId === 'string' &&
    typeof entry.startedAt === 'string'
  );
}
