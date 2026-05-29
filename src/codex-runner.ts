import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export type CodexEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; status?: string; text?: string }
  | { type: 'warning'; message: string }
  | { type: 'error'; message: string }
  | { type: 'done'; finalText: string; sessionId?: string };

export type CodexRunOptions = {
  codexBin: string;
  cwd: string;
  prompt: string;
  sessionId?: string;
  imagePaths?: string[];
  onEvent: (event: CodexEvent) => void | Promise<void>;
};

export type RunningCodex = {
  child: ChildProcessWithoutNullStreams;
  stop: () => void;
  finished: Promise<{ finalText: string; sessionId?: string }>;
};

export function runCodex(options: CodexRunOptions): RunningCodex {
  const imageArgs = (options.imagePaths ?? []).flatMap((imagePath) => ['--image', imagePath]);
  const args = options.sessionId
    ? ['exec', 'resume', '--json', '--skip-git-repo-check', ...imageArgs, options.sessionId, '-']
    : ['exec', '--json', '--skip-git-repo-check', ...imageArgs, '-'];

  const child = spawn(options.codexBin, args, {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stdin.end(options.prompt);

  let finalText = '';
  let sessionId = options.sessionId;
  const finished = new Promise<{ finalText: string; sessionId?: string }>((resolve, reject) => {
    const stdout = createInterface({ input: child.stdout });
    stdout.on('line', (line) => {
      const event = parseCodexJsonLine(line);
      if (!event) return;
      if (event.type === 'session') sessionId = event.sessionId;
      if (event.type === 'text') finalText += event.text;
      if (event.type === 'done') {
        finalText = event.finalText || finalText;
        sessionId = event.sessionId ?? sessionId;
      }
      void options.onEvent(event);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        const message = line.trim();
        if (!message) continue;
        if (isNonFatalStderr(message)) {
          void options.onEvent({ type: 'warning', message });
        } else {
          void options.onEvent({ type: 'error', message });
        }
      }
    });

    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve({ finalText, sessionId });
        return;
      }
      reject(new Error(`codex exited with code ${code ?? 'unknown'}${signal ? ` (${signal})` : ''}`));
    });
  });

  return {
    child,
    stop: () => child.kill('SIGTERM'),
    finished,
  };
}

function isNonFatalStderr(message: string): boolean {
  return /\bWARN(?:ING)?\b/.test(message) || message.startsWith('Reading additional input from stdin');
}

function parseCodexJsonLine(line: string): CodexEvent | undefined {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }

  const type = String(value.type ?? value.event ?? '');
  const item = recordAt(value, 'item');
  const sessionId = stringAt(value, ['thread_id', 'session_id', 'sessionId', 'conversation_id', 'id']);
  if ((type.includes('thread') || type.includes('session')) && sessionId) {
    return { type: 'session', sessionId };
  }

  const text = stringAt(value, ['text', 'delta', 'content', 'message']) ?? stringAt(item, ['text', 'content']);
  if (type.includes('error')) return { type: 'error', message: text ?? JSON.stringify(value) };
  if (type.includes('tool') || stringAt(item, ['type'])?.includes('tool')) {
    return {
      type: 'tool',
      name: stringAt(value, ['name', 'tool_name', 'toolName']) ?? stringAt(item, ['name']) ?? 'tool',
      status: stringAt(value, ['status']),
      text,
    };
  }
  if (type === 'item.completed' && stringAt(item, ['type']) === 'agent_message' && text) {
    return { type: 'text', text };
  }
  if (type.includes('done') || type.includes('completed') || type.includes('final')) {
    return { type: 'done', finalText: text ?? '', sessionId };
  }
  if (text) return { type: 'text', text };
  if (sessionId) return { type: 'session', sessionId };
  return undefined;
}

function recordAt(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const item = value[key];
  return typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {};
}

function stringAt(value: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const item = value[key];
    if (typeof item === 'string' && item.length > 0) return item;
  }
  return undefined;
}
