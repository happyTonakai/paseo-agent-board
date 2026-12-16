import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { boardSeenMarkRpc, boardSeenReadRpc, type SeenRecord } from "../shared/seen-rpc";

let context: PluginClientContext | null = null;
let records: ReadonlyMap<string, SeenRecord> = new Map();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Reads the host's seen records once; every client of this host shares them. */
export function startSeenStore(client: PluginClientContext): void {
  context = client;
  void client
    .rpc(boardSeenReadRpc, {})
    .then((result) => {
      const merged = new Map<string, SeenRecord>();
      for (const record of result.records) merged.set(record.key, record);
      // A mark made before this read resolved is newer than the snapshot.
      for (const [key, local] of records) {
        const remote = merged.get(key);
        if (!remote || local.seenAt > remote.seenAt) merged.set(key, local);
      }
      records = merged;
      notify();
    })
    .catch(() => {
      // An older server without the RPC, or a file it cannot read: no marks.
    });
}

export function seenRecordOf(key: string): SeenRecord | undefined {
  return records.get(key);
}

/**
 * Records an occurrence as seen, against the daemon's attention timestamp.
 * A mark the host did not keep is rolled back, so the card never claims a
 * state the next launch will not show.
 */
export async function markSeen(key: string, attentionAt: number): Promise<void> {
  const seenAt = Date.now();
  const previous = records.get(key);
  const next = new Map(records);
  next.set(key, { key, seenAt, attentionAt });
  records = next;
  notify();
  if (!context) return;
  try {
    const result = await context.rpc(boardSeenMarkRpc, { key, seenAt, attentionAt });
    if (!result.ok) throw new Error(result.error ?? "the host did not keep the mark");
  } catch {
    const rollback = new Map(records);
    if (previous) rollback.set(key, previous);
    else rollback.delete(key);
    records = rollback;
    notify();
  }
}

export function useSeenRecords(): ReadonlyMap<string, SeenRecord> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => records,
  );
}
