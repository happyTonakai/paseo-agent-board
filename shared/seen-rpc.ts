import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const seenRecordSchema = z.object({ key: z.string(), seenAt: z.number() });
export type SeenRecord = z.output<typeof seenRecordSchema>;

/** The agent occurrences this host's board has shown, by `serverId/agentId`. */
export const boardSeenReadRpc = defineRpc({
  name: "agent-board.seen.read",
  input: z.object({}),
  output: z.object({ records: z.array(seenRecordSchema) }),
});

/** Records one occurrence as seen: the board moves it to Read until its attention changes. */
export const boardSeenMarkRpc = defineRpc({
  name: "agent-board.seen.mark",
  input: z.object({ key: z.string(), seenAt: z.number() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});
