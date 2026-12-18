import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const HOST_MODULES = ["@getpaseo/client/internal/daemon-client", "@getpaseo/server/daemon-control", "ws"] as const;

/** Only what the board asks of the daemon: does it know this agent, and clear its attention. */
export interface LocalDaemon {
  fetchAgent(agentId: string): Promise<unknown | null>;
  clearAgentAttention(agentId: string | string[]): Promise<void>;
  setAgentModel(agentId: string, modelId: string): Promise<void>;
  setAgentThinkingOption(agentId: string, thinkingOptionId: string): Promise<unknown>;
  cancelAgent(agentId: string): Promise<void>;
  close(): Promise<void>;
}

interface DaemonClientModule {
  DaemonClient: new (options: Record<string, unknown>) => LocalDaemon & { connect(): Promise<void> };
}

interface DaemonControlModule {
  resolvePaseoHome(env: NodeJS.ProcessEnv): string;
  readDaemonInstance(home: string): Promise<{ listen?: string } | null>;
  readLocalCredentialForTarget(home: string, target: string): string | null;
}

interface WsModule {
  default?: unknown;
  WebSocket?: unknown;
}

/** The daemon's `listen` as a WebSocket URL: "127.0.0.1:6767" or a unix socket path. */
function socketTarget(listen: string): { url: string; socketPath?: string } | null {
  if (listen.startsWith("unix://") || listen.startsWith("/")) {
    const socketPath = listen.replace(/^unix:\/\//, "");
    return { url: `ws+unix://${socketPath}:/ws`, socketPath };
  }
  if (/^[^/\s]+:\d+$/.test(listen)) return { url: `ws://${listen}/ws` };
  return null;
}

/** A host with no daemon is not asked again for a few seconds, and said so at most every five minutes. */
let unavailableUntil = 0;
let lastNote = 0;
function noteFailure(message: string): void {
  const now = Date.now();
  if (now - lastNote < 300_000) return;
  lastNote = now;
  console.warn(`[agent-board] ${message}`);
}

/**
 * A short-lived client of this host's daemon, built from the host's own
 * packages so it speaks the daemon's protocol version. The plugin process runs
 * from `@getpaseo/server`'s plugin process, so its dependencies resolve from
 * there; the address and local credential come from `PASEO_HOME`, as the CLI
 * finds them. Null where any of it is missing.
 */
export async function connectLocalDaemon(clientId = "cid_agent_board"): Promise<LocalDaemon | null> {
  if (Date.now() < unavailableUntil) return null;
  const entry = process.argv[1];
  if (!entry) {
    unavailableUntil = Date.now() + 5_000;
    noteFailure("cannot find this plugin's process entry; Paseo's own tab will not follow");
    return null;
  }
  try {
    const require = createRequire(entry);
    const load = (id: string) => import(pathToFileURL(require.resolve(id)).href);
    const [clientModule, control, ws] = (await Promise.all(HOST_MODULES.map(load))) as [
      DaemonClientModule,
      DaemonControlModule,
      WsModule,
    ];
    const home = process.env.PASEO_HOME || control.resolvePaseoHome(process.env);
    const listen = (await control.readDaemonInstance(home))?.listen;
    if (typeof listen !== "string" || !listen.trim()) return null;
    const target = socketTarget(listen.trim());
    if (!target) return null;
    const WebSocket = (ws.default ?? ws.WebSocket) as new (url: string, protocols?: string | string[], options?: unknown) => unknown;
    const client = new clientModule.DaemonClient({
      url: target.url,
      clientId,
      clientType: "cli",
      localCredential: () => control.readLocalCredentialForTarget(home, listen) ?? undefined,
      connectTimeoutMs: 3_000,
      webSocketFactory: (url: string, config?: { headers?: Record<string, string>; protocols?: string | string[] }) =>
        new WebSocket(url, config?.protocols, {
          headers: config?.headers,
          ...(target.socketPath ? { socketPath: target.socketPath } : {}),
        }),
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
    } catch {
      await client.close().catch(() => {});
      unavailableUntil = Date.now() + 5_000;
      noteFailure("cannot reach this host's daemon; Paseo's own tab will not follow");
      return null;
    }
    unavailableUntil = 0;
    return client;
  } catch {
    unavailableUntil = Date.now() + 5_000;
    noteFailure("cannot build a client of this host's daemon; Paseo's own tab will not follow");
    return null;
  }
}

/**
 * Clears this host's daemon attention, so Paseo's own tab follows the board.
 * A remote agent id, or a daemon without the call, is refused and ignored: the
 * board's own record still moves the card. No fetch first: it would double the
 * window in which attention raised after the click is cleared away.
 */
export async function clearLocalAttention(agentId: string): Promise<void> {
  const daemon = await connectLocalDaemon();
  if (!daemon) return;
  try {
    await daemon.clearAgentAttention([agentId]);
  } catch {
    // A remote id, or a daemon that will not clear it.
  } finally {
    await daemon.close().catch(() => {});
  }
}
