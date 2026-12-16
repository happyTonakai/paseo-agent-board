import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SeenRecord } from "../shared/seen-rpc";

const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 1000;

/** The same home the daemon resolves: a `~` or relative `PASEO_HOME` is expanded, not taken literally. */
function paseoHome(): string {
  const raw = process.env.PASEO_HOME?.trim();
  if (!raw) return join(homedir(), ".paseo");
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  return resolve(expanded);
}

/** Under the daemon's home, apart from every other plugin, like Better Paseo's own marks. */
function filePath(): string {
  return join(paseoHome(), "plugin-data", "paseo-agent-board", "seen.json");
}

/**
 * The agent occurrences this board has shown, in memory and mirrored to one
 * JSON file: a plugin reload or a daemon restart keeps them, and every client
 * of this host shares the same record. A missing file reads as none; a file
 * that cannot be read is an error, never an empty history.
 */
export function createSeenStore(now: () => number = Date.now) {
  let records: Map<string, SeenRecord> | null = null;
  let loading: Promise<Map<string, SeenRecord>> | null = null;
  let writes: Promise<void> = Promise.resolve();

  function load(): Promise<Map<string, SeenRecord>> {
    if (records) return Promise.resolve(records);
    if (!loading) {
      loading = (async () => {
        const map = new Map<string, SeenRecord>();
        let raw: string;
        try {
          raw = await readFile(filePath(), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return map;
          throw error;
        }
        const parsed = JSON.parse(raw) as { records?: unknown };
        if (!Array.isArray(parsed.records)) throw new Error("seen records file is not a list");
        for (const record of parsed.records as SeenRecord[]) {
          if (typeof record?.key === "string" && typeof record?.seenAt === "number") map.set(record.key, record);
        }
        return map;
      })();
    }
    const pending = loading;
    return pending.then(
      (map) => {
        records = map;
        loading = null;
        return map;
      },
      (error) => {
        loading = null;
        throw error;
      },
    );
  }

  async function persist(map: ReadonlyMap<string, SeenRecord>): Promise<void> {
    const path = filePath();
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ records: [...map.values()] }));
    await rename(temporary, path);
  }

  /** A client's future timestamp must neither pin a record nor evict a real one: the host's clock bounds it. */
  function effectiveTime(record: SeenRecord, at: number): number {
    return Math.min(record.seenAt, at);
  }

  function prune(map: Map<string, SeenRecord>): void {
    const at = now();
    const cutoff = at - KEPT_MS;
    for (const [key, record] of map) if (effectiveTime(record, at) < cutoff) map.delete(key);
    if (map.size <= MAX_RECORDS) return;
    const oldest = [...map]
      .sort((left, right) => effectiveTime(left[1], at) - effectiveTime(right[1], at))
      .slice(0, map.size - MAX_RECORDS);
    for (const [key] of oldest) map.delete(key);
  }

  return {
    async list(): Promise<SeenRecord[]> {
      const map = await load();
      return [...map.values()];
    },

    async mark(record: SeenRecord): Promise<void> {
      const map = await load();
      const previous = map.get(record.key);
      map.set(record.key, record);
      prune(map);
      // Persist this exact state, and let one failed write not poison the next.
      const snapshot = new Map(map);
      writes = writes.catch(() => {}).then(() => persist(snapshot));
      try {
        await writes;
      } catch (error) {
        if (previous) map.set(record.key, previous);
        else map.delete(record.key);
        throw error;
      }
    },
  };
}
