import type { PluginClientContext } from "@getpaseo/plugin/client";

/** The plugin's client context, for RPC calls made from screens that do not receive it. */
let current: PluginClientContext | null = null;

export function setPluginClient(client: PluginClientContext): void {
  current = client;
}

export function pluginClient(): PluginClientContext | null {
  return current;
}
