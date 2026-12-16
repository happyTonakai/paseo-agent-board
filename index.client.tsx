import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BoardScreen } from "./client/board";
import { BoardSidebarItem } from "./client/sidebar";
import { startSeenStore } from "./client/seen";
import { messages } from "./client/strings";
import { SCREEN_ID } from "./shared/screen-id";

export default function contribute(client: PluginClientContext) {
  startSeenStore(client);
  client.addScreen({ id: SCREEN_ID, title: () => messages.message("board"), Component: BoardScreen });
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: messages.message("board"), Component: BoardSidebarItem });
  return () => {};
}
