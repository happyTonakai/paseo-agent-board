import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View, useWindowDimensions } from "react-native";
import { useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { DetailPane } from "./detail";
import { hostInk, isDarkSurface, useHostColors } from "./host-colors";
import { markSeen, useSeenRecords } from "./seen";
import { messages } from "./strings";
import { attentionAtOf, groupOf, inWindow, toneOf, type BoardGroup } from "./status";
import { useBoardState, type BoardAgent, type BoardHost } from "./store";

const GROUPS: readonly BoardGroup[] = ["unread", "running", "read", "archived"];
type WindowId = "24h" | "7d" | "all";
const WINDOWS: ReadonlyArray<{ id: WindowId; ms: number | null }> = [
  { id: "24h", ms: 24 * 60 * 60 * 1000 },
  { id: "7d", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "all", ms: null },
];

function timeOf(value: string | null | undefined): number {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : 0;
}

function whenText(value: string | null | undefined, locale: string): string {
  const time = value ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) return "";
  const zh = locale.startsWith("zh");
  const diff = Date.now() - time;
  if (diff < 60_000) return zh ? "刚刚" : "now";
  if (diff < 60 * 60_000) return zh ? `${Math.floor(diff / 60_000)} 分钟` : `${Math.floor(diff / 60_000)}m`;
  if (diff < 24 * 60 * 60_000) return zh ? `${Math.floor(diff / (60 * 60_000))} 小时` : `${Math.floor(diff / (60 * 60_000))}h`;
  return new Date(time).toLocaleDateString(locale, { month: "short", day: "numeric" });
}

function sortAgents(group: BoardGroup, list: readonly BoardAgent[]): BoardAgent[] {
  return [...list].sort((left, right) => {
    if (group === "running") {
      const a = timeOf(left.agent.activeTurn?.startedAt ?? left.agent.updatedAt);
      const b = timeOf(right.agent.activeTurn?.startedAt ?? right.agent.updatedAt);
      return a - b;
    }
    const at = (entry: BoardAgent) => {
      if (group === "unread") return timeOf(entry.agent.attentionTimestamp ?? entry.agent.updatedAt);
      if (group === "archived") return timeOf(entry.agent.archivedAt ?? entry.agent.updatedAt);
      return timeOf(entry.agent.updatedAt);
    };
    return at(right) - at(left);
  });
}

function dotColor(tone: ReturnType<typeof toneOf>, colors: PluginScreenProps["theme"]["colors"]): string {
  switch (tone) {
    case "danger":
      return colors.statusDanger;
    case "warning":
      return colors.statusWarning;
    case "success":
      return colors.statusSuccess;
    case "accent":
      return colors.accent;
    case "muted":
      return colors.foregroundMuted;
  }
}

function Chip(props: { label: string; active: boolean; colors: PluginScreenProps["theme"]["colors"]; onPress(): void; color?: string; textColor?: string; muted?: boolean }) {
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      style={{
        paddingHorizontal: 10,
        height: 28,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: props.active ? (props.color ?? props.colors.accent) : props.colors.border,
        backgroundColor: props.active ? props.colors.surface2 : "transparent",
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
      }}
    >
      {props.color ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: props.color }} /> : null}
      <Text style={{ fontSize: 12, color: props.textColor ?? (props.muted ? props.colors.foregroundMuted : props.colors.foreground) }}>{props.label}</Text>
    </Pressable>
  );
}

function SectionHeader(props: { label: string; count: number; color: string; colors: PluginScreenProps["theme"]["colors"] }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 4, paddingTop: 8, paddingBottom: 4 }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: props.color }} />
      <Text style={{ fontSize: 12, fontWeight: "700", color: props.colors.foreground }}>{props.label}</Text>
      <Text style={{ fontSize: 11, color: props.colors.foregroundMuted }}>{props.count}</Text>
    </View>
  );
}

function AgentRow(props: {
  entry: BoardAgent;
  hostLabel: string;
  hostInk?: string | null;
  seen?: import("../shared/seen-rpc").SeenRecord;
  selected: boolean;
  colors: PluginScreenProps["theme"]["colors"];
  locale: string;
  onPress(): void;
  onOpen?: () => void;
}) {
  const { entry, colors } = props;
  const tone = toneOf(entry.agent, props.seen);
  const lastPress = useRef(0);
  const press = () => {
    const now = Date.now();
    if (props.onOpen && now - lastPress.current < 350) {
      lastPress.current = 0;
      props.onOpen();
      return;
    }
    lastPress.current = now;
    props.onPress();
  };
  const when = whenText(
    groupOf(entry.agent, props.seen) === "archived" ? (entry.agent.archivedAt ?? entry.agent.updatedAt) : entry.agent.updatedAt,
    props.locale,
  );
  const metaParts = [entry.agent.provider, entry.projectName, entry.workspaceName].filter(Boolean).join(" · ");
  return (
    <Pressable
      onPress={press}
      onLongPress={props.onOpen}
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        gap: 3,
        backgroundColor: props.selected ? colors.surface2 : "transparent",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor(tone, colors) }} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: 14, fontWeight: props.selected ? "600" : "500" }}>
          {entry.agent.title ?? entry.agent.id}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{when}</Text>
      </View>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, paddingLeft: 16 }}>
        {metaParts ? `${metaParts} · ` : null}
        <Text style={props.hostInk ? { color: props.hostInk } : undefined}>{props.hostLabel}</Text>
      </Text>
    </Pressable>
  );
}

export function BoardScreen({ theme, layout, navigation, host }: PluginScreenProps) {
  const { t, locale } = useTranslation(messages);
  const state = useBoardState();
  const seen = useSeenRecords();
  const hostColors = useHostColors();
  const dark = isDarkSurface(theme.colors.surface0);
  // Hooks must run before the compact early return below.
  const { width: viewportWidth, height: viewportHeight } = useWindowDimensions();
  const [hostFilter, setHostFilter] = useState<string | null>(null);
  const [windowId, setWindowId] = useState<WindowId>("24h");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // The time window is relative to now: recompute once a minute even with no store update.
  const [, setMinute] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setMinute((value) => value + 1), 60_000);
    return () => clearInterval(timer);
  }, []);

  const windowMs = WINDOWS.find((entry) => entry.id === windowId)?.ms ?? null;
  const now = Date.now();
  const hostLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of state.hosts) map.set(host.serverId, host.label);
    return map;
  }, [state.hosts]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return state.agents.filter((entry) => {
      if (hostFilter && entry.serverId !== hostFilter) return false;
      if (!needle) return true;
      const haystack = [entry.agent.title ?? "", entry.projectName ?? "", entry.workspaceName ?? "", hostLabels.get(entry.serverId) ?? ""]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [state.agents, hostFilter, query, hostLabels]);

  const grouped = useMemo(() => {
    const map = new Map<BoardGroup, BoardAgent[]>();
    for (const group of GROUPS) map.set(group, []);
    for (const entry of filtered) {
      const group = groupOf(entry.agent, seen.get(entry.key));
      const at = group === "archived" ? (entry.agent.archivedAt ?? entry.agent.updatedAt) : entry.agent.updatedAt;
      if (!inWindow(group, at, windowMs, now)) continue;
      map.get(group)?.push(entry);
    }
    for (const group of GROUPS) map.set(group, sortAgents(group, map.get(group) ?? []));
    return map;
    // `now` moves every minute; recomputing on the store's updates is enough for a time window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, windowMs, seen, now]);

  const selected = useMemo(
    () => state.agents.find((entry) => entry.key === selectedKey) ?? null,
    [state.agents, selectedKey],
  );

  // Looking at a finished turn is reading it: the board moves it to Read until attention is raised again.
  const select = (entry: BoardAgent) => {
    setSelectedKey(entry.key);
    if (groupOf(entry.agent, seen.get(entry.key)) === "unread") void markSeen(entry.key, attentionAtOf(entry.agent));
  };
  const openNative = typeof navigation?.openAgent === "function"
    ? (entry: BoardAgent) => {
        if (groupOf(entry.agent, seen.get(entry.key)) === "unread") void markSeen(entry.key, attentionAtOf(entry.agent));
        navigation.openAgent({ agentId: entry.agent.id, serverId: entry.serverId });
      }
    : undefined;

  const detail = selected ? (
    <DetailPane
      key={selected.key}
      theme={theme}
      layout={layout}
      host={{ serverId: selected.serverId, label: hostLabels.get(selected.serverId) ?? selected.serverId, status: "online" } as BoardHost}
      agent={selected.agent}
      hostInk={hostInk(hostColors, selected.serverId, dark)}
      seen={seen.get(selected.key)}
      localHost={selected.serverId === host.id}
      onOpen={openNative ? () => openNative(selected) : undefined}
      onBack={layout.compact ? () => setSelectedKey(null) : undefined}
    />
  ) : null;

  if (layout.compact && detail) return detail;

  const header = (
    <View style={{ paddingHorizontal: 12, paddingTop: 12, paddingBottom: 8, gap: 8, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>{t("board")}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{filtered.length}</Text>
        <View style={{ flex: 1 }} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={t("search")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            width: layout.compact ? 160 : 220,
            height: 30,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            color: theme.colors.foreground,
            backgroundColor: theme.colors.surface1,
            fontSize: 13,
          }}
        />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, alignItems: "center" }}>
        <Chip label={t("allHosts")} active={hostFilter === null} colors={theme.colors} onPress={() => setHostFilter(null)} />
        {state.hosts.map((host) => (
          <Chip
            key={host.serverId}
            label={host.label}
            colors={theme.colors}
            active={hostFilter === host.serverId}
            muted={host.status !== "online"}
            color={host.status === "online" ? (hostInk(hostColors, host.serverId, dark) ?? theme.colors.statusSuccess) : theme.colors.foregroundMuted}
            textColor={hostInk(hostColors, host.serverId, dark) ?? undefined}
            onPress={() => setHostFilter(host.serverId)}
          />
        ))}
        <View style={{ width: 1, height: 18, backgroundColor: theme.colors.border, marginHorizontal: 4 }} />
        {WINDOWS.map((entry) => (
          <Chip
            key={entry.id}
            label={entry.id === "24h" ? t("window24h") : entry.id === "7d" ? t("window7d") : t("windowAll")}
            colors={theme.colors}
            active={windowId === entry.id}
            onPress={() => setWindowId(entry.id)}
          />
        ))}
      </ScrollView>
    </View>
  );

  const rendered = GROUPS.some((group) => (grouped.get(group) ?? []).length > 0);
  // In portrait the message pane needs the room: the list keeps only what it needs for a row.
  const portrait = viewportHeight >= viewportWidth;
  const list = (
    <ScrollView
      style={
        layout.compact
          ? { width: "100%" }
          : portrait
            ? { width: "22%", minWidth: 150, maxWidth: 220 }
            : { width: "28%", minWidth: 180, maxWidth: 320 }
      }
      contentContainerStyle={{ padding: 10, gap: 4 }}
    >
      {!rendered ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, padding: 16 }}>{state.loading ? "…" : t("noAgents")}</Text>
      ) : (
        GROUPS.map((group) => {
          const entries = grouped.get(group) ?? [];
          if (entries.length === 0) return null;
          return (
            <View key={group} style={{ gap: 2 }}>
              <SectionHeader
                label={t(group)}
                count={entries.length}
                color={group === "unread" ? theme.colors.statusSuccess : group === "running" ? theme.colors.accent : theme.colors.foregroundMuted}
                colors={theme.colors}
              />
              {entries.map((entry) => (
                <AgentRow
                  key={entry.key}
                  entry={entry}
                  hostLabel={hostLabels.get(entry.serverId) ?? entry.serverId}
                  hostInk={hostInk(hostColors, entry.serverId, dark)}
                  seen={seen.get(entry.key)}
                  selected={entry.key === selectedKey}
                  colors={theme.colors}
                  locale={locale}
                  onPress={() => select(entry)}
                  onOpen={openNative ? () => openNative(entry) : undefined}
                />
              ))}
            </View>
          );
        })
      )}
    </ScrollView>
  );

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {header}
      {state.error ? (
        <View style={{ paddingHorizontal: 12, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{state.error}</Text>
        </View>
      ) : null}
      <View style={{ flex: 1, flexDirection: "row" }}>
        {list}
        {!layout.compact ? (
          <View style={{ flex: 1, borderLeftWidth: 1, borderLeftColor: theme.colors.border }}>
            {detail ?? (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{t("selectAgent")}</Text>
              </View>
            )}
          </View>
        ) : null}
      </View>
    </View>
  );
}
