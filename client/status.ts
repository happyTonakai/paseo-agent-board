import type { PaseoAgent } from "@getpaseo/client";

export type BoardGroup = "unread" | "running" | "read" | "archived";
export type BoardTone = "danger" | "warning" | "success" | "accent" | "muted";

export type StateBucket = "needs_input" | "failed" | "running" | "attention" | "done";

/**
 * The daemon's own status derivation (`packages/protocol/src/agent-state-bucket.ts`),
 * kept in step by hand: a plugin cannot import `@getpaseo/protocol` at runtime.
 */
export function bucketOf(agent: PaseoAgent): StateBucket {
  const permissionCount = agent.pendingPermissions?.length ?? 0;
  if (permissionCount > 0 || agent.attentionReason === "permission") return "needs_input";
  if (agent.requiresAttention === true && agent.attentionReason === "error") return "failed";
  if (agent.status === "running" || (agent.backgroundWork?.count ?? 0) > 0) return "running";
  if (agent.requiresAttention) return "attention";
  return "done";
}

/** When the daemon last raised attention on this agent. */
export function attentionAtOf(agent: PaseoAgent): number {
  const time = Date.parse(agent.attentionTimestamp ?? "");
  if (Number.isFinite(time)) return time;
  const updated = Date.parse(agent.updatedAt ?? "");
  return Number.isFinite(updated) ? updated : 0;
}

/**
 * `seenAt`: when this board last showed the agent's reply. A finished turn the
 * user has looked at is Read; a permission prompt is not answered by looking,
 * so it stays Unread until it is.
 */
export function groupOf(agent: PaseoAgent, seenAt?: number): BoardGroup {
  if (agent.archivedAt) return "archived";
  const bucket = bucketOf(agent);
  if (bucket === "running" || agent.status === "initializing") return "running";
  if (bucket === "done") return "read";
  if (bucket !== "needs_input" && agent.attentionReason !== "permission" && seenAt !== undefined && seenAt >= attentionAtOf(agent)) {
    return "read";
  }
  return "unread";
}

/** Unread carries its reason's colour: a permission prompt is orange, an error red, an unread turn green. */
export function toneOf(agent: PaseoAgent, seenAt?: number): BoardTone {
  switch (groupOf(agent, seenAt)) {
    case "archived":
    case "read":
      return "muted";
    case "running":
      return "accent";
    case "unread":
      if (agent.attentionReason === "permission") return "warning";
      if (agent.attentionReason === "error") return "danger";
      return "success";
  }
}

/** A subagent (Paseo child, 0.15+ metadata or 0.14 labels) is never on this board. */
export function isTopLevel(agent: PaseoAgent): boolean {
  const metadata = agent.metadata ?? {};
  if (typeof metadata.parentAgentId === "string" && metadata.parentAgentId.length > 0) return false;
  if (agent.labels?.["paseo.parent-agent-id"]) return false;
  return true;
}

/** Read and archived agents follow the time window; running and unread are always worth seeing. */
export function windowApplies(group: BoardGroup): boolean {
  return group === "read" || group === "archived";
}

export function inWindow(group: BoardGroup, at: string | null | undefined, windowMs: number | null, now = Date.now()): boolean {
  if (!windowApplies(group) || windowMs === null) return true;
  const time = at ? Date.parse(at) : Number.NaN;
  return Number.isFinite(time) ? now - time <= windowMs : false;
}
