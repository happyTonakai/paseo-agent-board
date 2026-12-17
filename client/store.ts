import type { AgentSnapshotPayload as PaseoAgent } from "@getpaseo/protocol/messages";
import { getPaseoClient as borrowPaseoClient, useHosts as useConfiguredHosts, type PluginHostSummary } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import { isTopLevel } from "./status";

/**
 * Paseo lends a plugin its host list and each host's API; an older Paseo has
 * neither, and the board then says so instead of crashing on an undefined export.
 */
const hostsApi = {
  useHosts: typeof useConfiguredHosts === "function" ? useConfiguredHosts : undefined,
  getPaseoClient: typeof borrowPaseoClient === "function" ? borrowPaseoClient : undefined,
};

export interface BoardHost {
  serverId: string;
  label: string;
  status: PluginHostSummary["status"];
}

export interface BoardAgent {
  /** `serverId/agentId`: the same id on two hosts is two agents. */
  key: string;
  serverId: string;
  agent: PaseoAgent;
  projectName: string | null;
  workspaceName: string | null;
}

export interface BoardState {
  hosts: BoardHost[];
  agents: BoardAgent[];
  /** Hosts whose list could not be read; their last agents stay on the board. */
  offline: readonly string[];
  loading: boolean;
  error: string | null;
}

const PAGE_LIMIT = 200;
const MAX_PAGES = 10;

interface ListEntry {
  agent: PaseoAgent;
  project?: { projectName?: string; workspaceName?: string | null } | null;
}

interface ListPayload {
  entries: ListEntry[];
  pageInfo?: { nextCursor?: string | null; hasMore?: boolean } | null;
  subscription?: SubscriptionLike | null;
}

interface SubscriptionLike {
  subscribe(observer: {
    snapshot(snapshot: ListPayload & { subscriptionId?: string }): void;
    update(message: unknown): void;
    error?(error: unknown): void;
  }): () => void;
  release(): Promise<void>;
}

type Listener = () => void;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class BoardStore {
  private state: BoardState = { hosts: [], agents: [], offline: [], loading: true, error: null };
  private listeners = new Set<Listener>();
  private lists = new Map<string, Map<string, BoardAgent>>();
  private subscriptions = new Map<string, SubscriptionLike>();
  private hostSignature = "";
  private generations = new Map<string, number>();
  private paging = new Map<string, number>();
  /** Agents a subscription removed since its last snapshot: a later page must not bring them back. */
  private removed = new Map<string, Set<string>>();
  private error: string | null = null;

  getState = (): BoardState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(patch: Partial<BoardState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Called whenever the host list or a host's status changes. */
  syncHosts(hosts: readonly PluginHostSummary[]): void {
    const signature = hosts.map((host) => `${host.serverId}:${host.status}:${host.label}`).join("|");
    if (signature === this.hostSignature) return;
    this.hostSignature = signature;
    const next: BoardHost[] = hosts.map((host) => ({ serverId: host.serverId, label: host.label, status: host.status }));
    for (const [serverId, subscription] of this.subscriptions) {
      const host = next.find((candidate) => candidate.serverId === serverId);
      if (!host || host.status !== "online") {
        this.subscriptions.delete(serverId);
        this.invalidate(serverId);
        void subscription.release().catch(() => {});
      }
    }
    // A host no longer configured keeps no list, subscription or in-flight page.
    const configured = new Set(next.map((host) => host.serverId));
    for (const serverId of [...this.lists.keys()]) {
      if (!configured.has(serverId)) {
        this.lists.delete(serverId);
        this.removed.delete(serverId);
        this.invalidate(serverId);
      }
    }
    for (const host of next) {
      if (host.status === "online" && !this.subscriptions.has(host.serverId)) void this.openHost(host);
    }
    this.republish(next);
  }

  /** Bumps the host's generation and paging ticket: in-flight work from before is stale. */
  private invalidate(serverId: string): void {
    this.generations.set(serverId, (this.generations.get(serverId) ?? 0) + 1);
    this.paging.set(serverId, (this.paging.get(serverId) ?? 0) + 1);
    this.removed.delete(serverId);
  }

  /** The screen cannot be fed at all: say so instead of loading forever. */
  markUnsupported(message: string): void {
    this.error = message;
    this.emit({ loading: false, error: message });
  }

  private republish(hosts: BoardHost[] = this.state.hosts): void {
    const agents: BoardAgent[] = [];
    for (const map of this.lists.values()) for (const agent of map.values()) agents.push(agent);
    const offline = hosts.filter((host) => host.status !== "online" || !this.lists.has(host.serverId)).map((host) => host.serverId);
    const loading = hosts.some((host) => host.status === "online" && !this.lists.has(host.serverId));
    this.emit({ hosts, agents, offline, loading, error: this.error });
  }

  private async openHost(host: BoardHost): Promise<void> {
    const generation = (this.generations.get(host.serverId) ?? 0) + 1;
    this.generations.set(host.serverId, generation);
    const stale = () => this.generations.get(host.serverId) !== generation;
    const borrow = hostsApi.getPaseoClient;
    if (!borrow) {
      this.error = "This Paseo version cannot lend other hosts to a plugin.";
      this.republish();
      return;
    }
    let paseo: ReturnType<typeof borrowPaseoClient>;
    try {
      paseo = borrow(host.serverId);
    } catch (error) {
      this.error = errorText(error);
      this.republish();
      return;
    }
    const filter = { includeArchived: true, includeBackground: true };
    try {
      const result = (await paseo.agents.list({
        filter,
        page: { limit: PAGE_LIMIT },
        subscribe: {},
      })) as unknown as ListPayload;
      if (stale()) {
        void result.subscription?.release().catch(() => {});
        return;
      }
      if (result.subscription) this.subscriptions.set(host.serverId, result.subscription);
      this.error = null;
      this.applySnapshot(host.serverId, paseo, generation, filter, result);
      result.subscription?.subscribe({
        snapshot: (snapshot) => {
          if (stale()) return;
          this.applySnapshot(host.serverId, paseo, generation, filter, snapshot);
        },
        update: (message) => {
          if (stale()) return;
          this.applyUpdate(host.serverId, message);
        },
        error: () => {
          // The host dropped: keep what was read, stop feeding it, and try again shortly.
          if (stale()) return;
          const target = this.state.hosts.find((candidate) => candidate.serverId === host.serverId);
          if (!target) return;
          this.subscriptions.delete(target.serverId);
          this.invalidate(target.serverId);
          this.republish();
          setTimeout(() => {
            const current = this.state.hosts.find((candidate) => candidate.serverId === target.serverId);
            if (current?.status === "online" && !this.subscriptions.has(target.serverId)) void this.openHost(current);
          }, 3_000);
        },
      });
      this.republish();
    } catch (error) {
      if (stale()) return;
      this.error = errorText(error);
      // Keep the host loaded with an empty list: dropping it would leave the board loading forever.
      this.lists.set(host.serverId, new Map());
      this.republish();
    }
  }

  private applySnapshot(
    serverId: string,
    paseo: ReturnType<typeof borrowPaseoClient>,
    generation: number,
    filter: { includeArchived: boolean; includeBackground: boolean },
    payload: ListPayload,
  ): void {
    const map = new Map<string, BoardAgent>();
    this.paging.set(serverId, (this.paging.get(serverId) ?? 0) + 1);
    this.removed.delete(serverId);
    this.ingest(serverId, map, payload.entries ?? [], false);
    this.lists.set(serverId, map);
    this.republish();
    const cursor = payload.pageInfo?.nextCursor;
    if (cursor) void this.pageMore(serverId, paseo, generation, filter, cursor, 1);
  }

  private async pageMore(
    serverId: string,
    paseo: ReturnType<typeof borrowPaseoClient>,
    generation: number,
    filter: { includeArchived: boolean; includeBackground: boolean },
    cursor: string,
    page: number,
    retries = 1,
  ): Promise<void> {
    const ticket = (this.paging.get(serverId) ?? 0) + 1;
    this.paging.set(serverId, ticket);
    const stale = () => this.generations.get(serverId) !== generation || this.paging.get(serverId) !== ticket;
    try {
      const payload = (await paseo.agents.list({
        filter,
        page: { limit: PAGE_LIMIT, cursor },
      })) as unknown as ListPayload;
      if (stale()) return;
      const map = this.lists.get(serverId) ?? new Map<string, BoardAgent>();
      this.ingest(serverId, map, payload.entries ?? [], true);
      this.lists.set(serverId, map);
      this.republish();
      const next = payload.pageInfo?.nextCursor;
      if (next && page < MAX_PAGES) void this.pageMore(serverId, paseo, generation, filter, next, page + 1);
    } catch {
      if (stale() || retries <= 0) return;
      setTimeout(() => {
        if (!stale()) void this.pageMore(serverId, paseo, generation, filter, cursor, page, retries - 1);
      }, 3_000);
    }
  }

  private ingest(serverId: string, map: Map<string, BoardAgent>, entries: readonly ListEntry[], keepExisting: boolean): void {
    const removed = keepExisting ? this.removed.get(serverId) : undefined;
    for (const entry of entries) {
      if (!entry?.agent) continue;
      const id = entry.agent.id;
      // A page fetched while updates arrived must not resurrect what was removed, nor
      // overwrite a newer upsert with the older snapshot it was fetched from.
      if (removed?.has(id)) continue;
      if (keepExisting && map.has(id)) continue;
      if (!isTopLevel(entry.agent)) {
        map.delete(id);
        continue;
      }
      map.set(id, {
        key: `${serverId}/${id}`,
        serverId,
        agent: entry.agent,
        projectName: entry.project?.projectName ?? null,
        workspaceName: entry.project?.workspaceName ?? null,
      });
    }
  }

  private applyUpdate(serverId: string, message: unknown): void {
    const payload = (message as { type?: string; payload?: { kind?: string; agent?: PaseoAgent; agentId?: string; project?: { projectName?: string; workspaceName?: string | null } | null } })?.payload;
    const type = (message as { type?: string })?.type;
    if (type !== "agent_update" || !payload) return;
    const map = this.lists.get(serverId);
    if (!map) return;
    if (payload.kind === "upsert" && payload.agent) {
      const agent = payload.agent;
      if (!isTopLevel(agent)) {
        if (map.delete(agent.id)) this.republish();
        return;
      }
      const previous = map.get(agent.id);
      const project = payload.project;
      map.set(agent.id, {
        key: `${serverId}/${agent.id}`,
        serverId,
        agent,
        // An explicit null clears the project; an omitted one keeps what was known.
        projectName: project === null ? null : (project?.projectName ?? previous?.projectName ?? null),
        workspaceName: project === null ? null : (project?.workspaceName ?? previous?.workspaceName ?? null),
      });
      this.republish();
    } else if (payload.kind === "remove" && payload.agentId) {
      const gone = this.removed.get(serverId) ?? new Set<string>();
      gone.add(payload.agentId);
      this.removed.set(serverId, gone);
      if (map.delete(payload.agentId)) this.republish();
    }
  }
}

export const boardStore = new BoardStore();

export function useBoardState(): BoardState {
  const use = hostsApi.useHosts;
  const hosts = use ? use() : [];
  const signature = hosts.map((host) => `${host.serverId}:${host.status}:${host.label}`).join("|");
  useEffect(() => {
    if (!use) {
      boardStore.markUnsupported("This Paseo version cannot lend its host list to a plugin.");
      return;
    }
    boardStore.syncHosts(hosts);
    // `signature` is the host list's content; the array identity changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, use]);
  return useSyncExternalStore(boardStore.subscribe, boardStore.getState);
}
