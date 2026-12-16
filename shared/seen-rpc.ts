import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * One occurrence the board has shown. `attentionAt` is the daemon's own
 * attention timestamp, compared against the agent's later on the daemon's
 * clock, so a skewed device clock cannot make a viewed agent unread again.
 */
/** `serverId/agentId`; daemon agent ids are UUID-like, so the shape is checkable. */
const keyPattern = /^[^\s/]{1,200}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

export const seenRecordSchema = z.object({
  key: z.string().min(1).max(300).regex(keyPattern),
  seenAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  attentionAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export type SeenRecord = z.output<typeof seenRecordSchema>;

/** The agent occurrences this host's board has shown, by `serverId/agentId`. */
export const boardSeenReadRpc = defineRpc({
  name: "agent-board.seen.read",
  input: z.object({}),
  output: z.object({ records: z.array(seenRecordSchema).max(2000) }),
});

/** Records one occurrence as seen: the board moves it to Read until its attention changes. */
export const boardSeenMarkRpc = defineRpc({
  name: "agent-board.seen.mark",
  input: seenRecordSchema,
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});
