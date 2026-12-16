import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { boardSeenMarkRpc, boardSeenReadRpc } from "../shared/seen-rpc";

let context: PluginClientContext | null = null;
let records: ReadonlyMap<string, number> = new Map();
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
      records = new Map(result.records.map((record) => [record.key, record.seenAt]));
      notify();
    })
    .catch(() => {
      // An older server without the RPC: the board simply has no seen records.
    });
}

export function seenAtOf(key: string): number | undefined {
  return records.get(key);
}

export async function markSeen(key: string): Promise<void> {
  const seenAt = Date.now();
  const next = new Map(records);
  next.set(key, seenAt);
  records = next;
  notify();
  if (!context) return;
  try {
    await context.rpc(boardSeenMarkRpc, { key, seenAt });
  } catch {
    // The local record still moves the card; the next launch reads the file back.
  }
}

export function useSeenRecords(): ReadonlyMap<string, number> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => records,
  );
}
