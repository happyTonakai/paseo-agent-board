import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SeenRecord } from "../shared/seen-rpc";

const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 1000;

/** Under the daemon's home, apart from every other plugin, like Better Paseo's own marks. */
function filePath(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-agent-board", "seen.json");
}

/**
 * The agent occurrences this board has shown, in memory and mirrored to one
 * JSON file: a plugin reload or a daemon restart keeps them, and every client
 * of this host shares the same record. A missing or corrupt file reads as none.
 */
export function createSeenStore(now: () => number = Date.now) {
  let records: Map<string, number> | null = null;
  let writes: Promise<void> = Promise.resolve();

  async function load(): Promise<Map<string, number>> {
    if (records) return records;
    const map = new Map<string, number>();
    try {
      const parsed = JSON.parse(await readFile(filePath(), "utf8")) as { records?: unknown };
      if (Array.isArray(parsed.records)) {
        for (const record of parsed.records as SeenRecord[]) {
          if (typeof record?.key === "string" && typeof record?.seenAt === "number") map.set(record.key, record.seenAt);
        }
      }
    } catch {
      // No file yet, or one this version cannot read: nothing is seen.
    }
    records = map;
    return map;
  }

  async function persist(map: Map<string, number>): Promise<void> {
    const path = filePath();
    const kept: SeenRecord[] = [...map].map(([key, seenAt]) => ({ key, seenAt }));
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify({ records: kept }));
    await rename(temporary, path);
  }

  return {
    async list(): Promise<SeenRecord[]> {
      const map = await load();
      return [...map].map(([key, seenAt]) => ({ key, seenAt }));
    },

    async mark(key: string, seenAt: number): Promise<void> {
      const map = await load();
      map.set(key, seenAt);
      const cutoff = now() - KEPT_MS;
      for (const [oldKey, at] of map) if (at < cutoff) map.delete(oldKey);
      if (map.size > MAX_RECORDS) {
        const oldest = [...map].sort((left, right) => left[1] - right[1]).slice(0, map.size - MAX_RECORDS);
        for (const [oldKey] of oldest) map.delete(oldKey);
      }
      writes = writes.then(() => persist(map));
      await writes;
    },
  };
}
