import type { PluginServerContext } from "@getpaseo/plugin/server";
import { agentCancelRpc, agentSetModelRpc, agentSetThinkingRpc } from "./shared/agent-rpc";
import { boardSeenMarkRpc, boardSeenReadRpc } from "./shared/seen-rpc";
import { clearLocalAttention, connectLocalDaemon, type LocalDaemon } from "./server/host-daemon";
import { createSeenStore } from "./server/seen-store";

/** The key is `serverId/agentId`; a daemon agent id never contains a slash. */
function agentIdOf(key: string): string | null {
  const slash = key.indexOf("/");
  return slash > 0 && slash < key.length - 1 ? key.slice(slash + 1) : null;
}

/** One daemon call for this host's own agents, with its failure returned to the board. */
async function withLocalDaemon(action: (daemon: LocalDaemon) => Promise<void>): Promise<{ ok: boolean; error: string | null }> {
  const daemon = await connectLocalDaemon();
  if (!daemon) return { ok: false, error: "This host's daemon is not reachable." };
  try {
    await action(daemon);
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await daemon.close().catch(() => {});
  }
}

export default function contribute(server: PluginServerContext) {
  const seen = createSeenStore();
  server.handle(boardSeenReadRpc, async () => ({ records: await seen.list() }));
  server.handle(boardSeenMarkRpc, async (input) => {
    const { key, seenAt, attentionAt } = input;
    try {
      await seen.mark({ key, seenAt, attentionAt });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    // Paseo's own tab follows for this host's agents; a remote id is not known here and is left alone.
    const agentId = agentIdOf(key);
    if (agentId) void clearLocalAttention(agentId);
    return { ok: true, error: null };
  });
  server.handle(agentSetModelRpc, ({ agentId, modelId }) => withLocalDaemon((daemon) => daemon.setAgentModel(agentId, modelId)));
  server.handle(agentSetThinkingRpc, ({ agentId, thinkingOptionId }) =>
    withLocalDaemon(async (daemon) => {
      await daemon.setAgentThinkingOption(agentId, thinkingOptionId);
    }),
  );
  server.handle(agentCancelRpc, ({ agentId }) => withLocalDaemon((daemon) => daemon.cancelAgent(agentId)));
  return () => {};
}
