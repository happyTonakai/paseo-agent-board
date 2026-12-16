import { useTranslation, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { messages } from "./strings";
import { useSeenRecords } from "./seen";
import { groupOf } from "./status";
import { useBoardState } from "./store";
import { SCREEN_ID } from "../shared/screen-id";

export function BoardSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const state = useBoardState();
  const seen = useSeenRecords();
  const unread = state.agents.reduce((count, entry) => count + (groupOf(entry.agent, seen.get(entry.key)) === "unread" ? 1 : 0), 0);
  return (
    <SidebarRow
      icon="LayoutGrid"
      label={t("board")}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
      trailing={
        unread > 0 ? (
          <Text style={{ color: theme.colors.statusSuccess, fontSize: 11, fontWeight: "700", paddingHorizontal: 4 }}>{unread}</Text>
        ) : undefined
      }
    />
  );
}
