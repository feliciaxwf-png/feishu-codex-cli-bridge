import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { WORKSPACES_PATH } from './paths.js';

type WorkspaceFile = {
  named?: Record<string, string>;
};

export class WorkspaceStore {
  private named: Record<string, string> = {};
  private loaded = false;

  constructor(private readonly path = WORKSPACES_PATH) {}

  async list(): Promise<Record<string, string>> {
    await this.load();
    return { ...this.named };
  }

  async get(name: string): Promise<string | undefined> {
    await this.load();
    return this.named[name];
  }

  async save(name: string, cwd: string): Promise<void> {
    await this.load();
    this.named[name] = cwd;
    await this.flush();
  }

  async remove(name: string): Promise<boolean> {
    await this.load();
    if (!(name in this.named)) return false;
    delete this.named[name];
    await this.flush();
    return true;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as WorkspaceFile;
      this.named = parsed.named ?? {};
    } catch {
      this.named = {};
    }
    this.loaded = true;
  }

  private async flush(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ named: this.named }, null, 2)}\n`, 'utf8');
  }
}
