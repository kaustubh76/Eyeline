import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Tiny file store for runtime state (.data/ by default, gitignored):
 * device tokens, recaps, scheduled nudges, Telegram offsets. Writes are
 * atomic (temp file + rename) so a crash never leaves half a JSON file.
 */
export class Store {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  path(name: string): string {
    return join(this.dir, name);
  }

  read<T>(name: string, fallback: T): T {
    const p = this.path(name);
    if (!existsSync(p)) return fallback;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  write(name: string, value: unknown): void {
    this.writeText(name, `${JSON.stringify(value, null, 2)}\n`);
  }

  writeText(name: string, text: string): void {
    const p = this.path(name);
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, p);
  }

  list(subdir: string): string[] {
    const p = this.path(subdir);
    return existsSync(p) ? readdirSync(p).sort() : [];
  }

  remove(name: string): void {
    rmSync(this.path(name), { recursive: true, force: true });
  }
}
