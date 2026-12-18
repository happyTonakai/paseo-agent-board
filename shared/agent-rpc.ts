import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** The daemon's agent ids: UUID-like, so the shape is checkable before it is forwarded. */
const agentIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/** Changes the agent's model. Only this host's own daemon can apply it. */
export const agentSetModelRpc = defineRpc({
  name: "agent-board.agent.set-model",
  input: z.object({
    agentId: z.string().regex(agentIdPattern),
    modelId: z.string().min(1).max(200),
  }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

/** Changes the agent's thinking level. Only this host's own daemon can apply it. */
export const agentSetThinkingRpc = defineRpc({
  name: "agent-board.agent.set-thinking",
  input: z.object({
    agentId: z.string().regex(agentIdPattern),
    thinkingOptionId: z.string().min(1).max(100),
  }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

/** Stops the agent's running turn. Only this host's own daemon can do it. */
export const agentCancelRpc = defineRpc({
  name: "agent-board.agent.cancel",
  input: z.object({ agentId: z.string().regex(agentIdPattern) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});
