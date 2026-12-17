import type { PaseoAgent } from "@getpaseo/client";
import { getPaseoClient, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import type { SeenRecord } from "../shared/seen-rpc";
import { messages } from "./strings";
import { toneOf } from "./status";
import type { BoardHost } from "./store";

/** One timeline entry as the daemon projects it: the item, plus the seq range it covers. */
interface TimelineEntry {
  item?: Record<string, unknown>;
  timestamp?: string;
  seqStart?: number;
  seqEnd?: number;
}

const TAIL_LIMIT = 120;
const OLDER_LIMIT = 120;
const MAX_BODY_CHARS = 6000;

type TimelineCursor = { epoch: string; seq: number };

type DetailView = {
  loading: boolean;
  loadingOlder: boolean;
  error: string | null;
  entries: TimelineEntry[];
  hasOlder: boolean;
};

function entryKey(entry: TimelineEntry, index: number): number {
  return typeof entry.seqStart === "number" ? entry.seqStart : -1 - index;
}

/** Newer entries replace the entry with the same seqStart, so a streaming reply grows in place. */
function mergeEntries(current: readonly TimelineEntry[], incoming: readonly TimelineEntry[]): TimelineEntry[] {
  const map = new Map<number, TimelineEntry>();
  current.forEach((entry, index) => map.set(entryKey(entry, index), entry));
  incoming.forEach((entry, index) => map.set(entryKey(entry, current.length + index), entry));
  return [...map.values()];
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

/** The line Paseo shows for a tool call, plus the body it hides behind a tap. */
function toolSummary(detail: Record<string, unknown>): { summary: string; body: string | null } {
  const type = String(detail.type ?? "");
  const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
  switch (type) {
    case "shell": {
      const output = text(detail.output);
      const code = detail.exitCode;
      const prefix = typeof code === "number" && code !== 0 ? `exit ${code}\n` : "";
      return { summary: String(detail.command ?? ""), body: output ? `${prefix}${output}` : null };
    }
    case "read":
      return { summary: String(detail.filePath ?? ""), body: text(detail.content) };
    case "edit": {
      const diff = text(detail.unifiedDiff);
      const pair = [text(detail.oldString), text(detail.newString)].filter(Boolean).join("\n→\n");
      return { summary: String(detail.filePath ?? ""), body: diff ?? (pair || null) };
    }
    case "write":
      return { summary: String(detail.filePath ?? ""), body: text(detail.content) };
    case "search": {
      const results = Array.isArray(detail.webResults)
        ? detail.webResults.map((result) => `${String(result?.title ?? "")} ${String(result?.url ?? "")}`).join("\n")
        : "";
      return { summary: String(detail.query ?? ""), body: text(detail.content) ?? (results || null) };
    }
    case "fetch":
      return { summary: String(detail.url ?? ""), body: text(detail.result) };
    case "sub_agent":
      return { summary: String(detail.description ?? detail.subAgentType ?? ""), body: text(detail.log) };
    case "plan":
      return { summary: String(detail.text ?? "").split("\n")[0] ?? "", body: text(detail.text) };
    case "plain_text":
      return { summary: String(detail.label ?? ""), body: text(detail.text) };
    default:
      return { summary: type, body: JSON.stringify(detail, null, 2).slice(0, MAX_BODY_CHARS) };
  }
}

export interface DetailPaneProps extends Pick<PluginScreenProps, "theme" | "layout"> {
  host: BoardHost;
  agent: PaseoAgent;
  /** The host's colour as Paseo draws it, null where it has none. */
  hostInk?: string | null;
  /** This board's mark for the agent, so the dot matches its row. */
  seen?: SeenRecord;
  onBack?: () => void;
  /** Opens the agent's own Paseo tab; absent on a host without client navigation. */
  onOpen?: () => void;
}

export function DetailPane({ theme, layout, host, agent, hostInk, seen, onBack, onOpen }: DetailPaneProps) {
  const { t } = useTranslation(messages);
  const [view, setView] = useState<DetailView>({ loading: true, loadingOlder: false, error: null, entries: [], hasOlder: false });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const cursorRef = useRef<TimelineCursor | null>(null);
  const epochRef = useRef<string | null>(null);
  const scrollRef = useRef<ScrollView | null>(null);
  const atBottomRef = useRef(true);
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const scrollToEnd = useCallback(() => {
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: false }), 0);
  }, []);

  useEffect(() => {
    const list = timers.current;
    return () => {
      for (const timer of list) clearTimeout(timer);
      list.length = 0;
    };
  }, []);

  // The whole stream, as Paseo's own panel reads it: the tail once, then follow it.
  useEffect(() => {
    let alive = true;
    cursorRef.current = null;
    epochRef.current = null;
    setExpanded(new Set());
    setView({ loading: true, loadingOlder: false, error: null, entries: [], hasOlder: false });
    const load = async () => {
      try {
        const paseo = getPaseoClient(host.serverId);
        const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: TAIL_LIMIT, projection: "projected" });
        if (!alive) return;
        const entries = (page.entries ?? []) as unknown as TimelineEntry[];
        epochRef.current = page.epoch;
        cursorRef.current = { epoch: page.epoch, seq: page.window?.maxSeq ?? 0 };
        setView({ loading: false, loadingOlder: false, error: page.error ?? null, entries, hasOlder: Boolean(page.hasOlder) });
        atBottomRef.current = true;
        scrollToEnd();
      } catch (error) {
        if (!alive) return;
        setView({ loading: false, loadingOlder: false, error: errorText(error), entries: [], hasOlder: false });
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, [host.serverId, agent.id, scrollToEnd]);

  // Follow the selected agent only: running fast, idle slowly.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      const cursor = cursorRef.current;
      if (alive && cursor) {
        try {
          const paseo = getPaseoClient(host.serverId);
          const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "after", cursor, limit: 0, projection: "projected" });
          if (!alive) return;
          if (page.epoch !== epochRef.current) {
            // The timeline was replaced (a new session): start again from its tail.
            epochRef.current = null;
            cursorRef.current = null;
            setView({ loading: true, loadingOlder: false, error: null, entries: [], hasOlder: false });
            const fresh = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: TAIL_LIMIT, projection: "projected" });
            if (!alive) return;
            epochRef.current = fresh.epoch;
            cursorRef.current = { epoch: fresh.epoch, seq: fresh.window?.maxSeq ?? 0 };
            setView({ loading: false, loadingOlder: false, error: fresh.error ?? null, entries: (fresh.entries ?? []) as unknown as TimelineEntry[], hasOlder: Boolean(fresh.hasOlder) });
            atBottomRef.current = true;
            scrollToEnd();
          } else {
            cursorRef.current = page.endCursor ?? cursor;
            const incoming = (page.entries ?? []) as unknown as TimelineEntry[];
            if (incoming.length > 0) {
              setView((current) => ({ ...current, entries: mergeEntries(current.entries, incoming) }));
              if (atBottomRef.current) scrollToEnd();
            }
          }
        } catch {
          // A transient read failure: the next poll tries again.
        }
      }
      if (alive) timer = setTimeout(poll, agent.status === "running" ? 1200 : 5000);
    };
    timer = setTimeout(poll, 800);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [host.serverId, agent.id, agent.status, scrollToEnd]);

  const loadOlder = async () => {
    const oldest = view.entries[0];
    const epoch = epochRef.current;
    if (!oldest || !epoch || view.loadingOlder) return;
    setView((current) => ({ ...current, loadingOlder: true }));
    try {
      const paseo = getPaseoClient(host.serverId);
      const cursor = { epoch, seq: typeof oldest.seqStart === "number" ? oldest.seqStart : 0 };
      const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "before", cursor, limit: OLDER_LIMIT, projection: "projected" });
      const older = (page.entries ?? []) as unknown as TimelineEntry[];
      setView((current) => ({
        ...current,
        entries: mergeEntries(older, current.entries),
        hasOlder: Boolean(page.hasOlder),
        loadingOlder: false,
      }));
    } catch {
      setView((current) => ({ ...current, loadingOlder: false }));
    }
  };

  const send = async () => {
    const text = draft.trim();
    if (text.length === 0 || sending) return;
    setSending(true);
    setSendError(null);
    // Clear now so text typed while the send is in flight is not wiped when it resolves.
    setDraft("");
    try {
      const paseo = getPaseoClient(host.serverId);
      await paseo.agents.ref(agent.id).send(text);
      // The stream is followed by polling; look again shortly after, when the prompt has landed.
      for (const delay of [500, 1500]) {
        timers.current.push(
          setTimeout(() => {
            try {
              const cursor = cursorRef.current;
              if (!cursor) return;
              void getPaseoClient(host.serverId)
                .agents.ref(agent.id)
                .timeline.refetch({ direction: "after", cursor, limit: 0, projection: "projected" })
                .then((page) => {
                  cursorRef.current = page.endCursor ?? cursor;
                  const incoming = (page.entries ?? []) as unknown as TimelineEntry[];
                  if (incoming.length > 0) setView((current) => ({ ...current, entries: mergeEntries(current.entries, incoming) }));
                })
                .catch(() => {});
            } catch {
              // The host went away: the next poll or the board says so.
            }
          }, delay),
        );
      }
    } catch (error) {
      setSendError(errorText(error));
      setDraft((current) => (current.length > 0 ? `${text}\n${current}` : text));
    } finally {
      setSending(false);
    }
  };

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    atBottomRef.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 48;
  };

  const toggle = (key: number) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const tone = toneOf(agent, seen);
  const dotColor =
    tone === "danger" ? theme.colors.statusDanger
    : tone === "warning" ? theme.colors.statusWarning
    : tone === "success" ? theme.colors.statusSuccess
    : tone === "accent" ? theme.colors.accent
    : theme.colors.foregroundMuted;

  const renderEntry = (entry: TimelineEntry, index: number) => {
    const item = entry.item;
    if (!item || typeof item.type !== "string") return null;
    const key = entryKey(entry, index);
    switch (item.type) {
      case "user_message": {
        const text = typeof item.text === "string" ? item.text : "";
        return (
          <View key={key} style={{ alignItems: "flex-end" }}>
            <View style={{ maxWidth: "85%", backgroundColor: theme.colors.accent, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }}>
              <Text selectable style={{ color: theme.colors.accentForeground, fontSize: 13, lineHeight: 19 }}>{text}</Text>
            </View>
          </View>
        );
      }
      case "assistant_message": {
        const text = typeof item.text === "string" ? item.text : "";
        if (text.trim().length === 0) return null;
        return (
          <View key={key} style={{ maxWidth: "100%" }}>
            <Markdown>{text}</Markdown>
          </View>
        );
      }
      case "reasoning": {
        const text = typeof item.text === "string" ? item.text : "";
        if (text.trim().length === 0) return null;
        const open = expanded.has(key);
        return (
          <Pressable key={key} onPress={() => toggle(key)} accessibilityRole="button">
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600", marginBottom: 2 }}>{t("thinking")}</Text>
            <Text selectable numberOfLines={open ? undefined : 1} style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18, fontStyle: "italic" }}>
              {text}
            </Text>
          </Pressable>
        );
      }
      case "tool_call": {
        const detail = (item.detail ?? {}) as Record<string, unknown>;
        const { summary, body } = toolSummary(detail);
        const status = String(item.status ?? "completed");
        const open = expanded.has(key);
        const color =
          status === "failed" ? theme.colors.statusDanger
          : status === "running" ? theme.colors.accent
          : theme.colors.foregroundMuted;
        return (
          <Pressable
            key={key}
            onPress={body ? () => toggle(key) : undefined}
            accessibilityRole={body ? "button" : undefined}
            style={{ gap: 4, borderLeftWidth: 2, borderLeftColor: color, paddingLeft: 8 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {String(item.name ?? detail.type ?? "tool")}
              </Text>
              <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 }}>{summary}</Text>
              {status === "running" ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} /> : null}
            </View>
            {open && body ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" }}>
                {body.slice(0, MAX_BODY_CHARS)}
              </Text>
            ) : null}
          </Pressable>
        );
      }
      case "todo": {
        const items = Array.isArray(item.items) ? item.items : [];
        if (items.length === 0) return null;
        return (
          <View key={key} style={{ gap: 2 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>{t("plan")}</Text>
            {items.map((task, taskIndex) => {
              const record = (task ?? {}) as { text?: unknown; completed?: unknown };
              return (
                <Text key={taskIndex} style={{ color: record.completed ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 12, lineHeight: 18 }}>
                  {record.completed ? "✓ " : "○ "}{String(record.text ?? "")}
                </Text>
              );
            })}
          </View>
        );
      }
      case "error":
        return (
          <Text key={key} selectable style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 18 }}>
            {String(item.message ?? "")}
          </Text>
        );
      case "notification": {
        const level = String(item.level ?? "info");
        const color = level === "error" ? theme.colors.statusDanger : level === "warning" ? theme.colors.statusWarning : theme.colors.foregroundMuted;
        return (
          <Text key={key} selectable style={{ color, fontSize: 12, lineHeight: 18 }}>
            {String(item.message ?? "")}
          </Text>
        );
      }
      case "compaction":
        return (
          <View key={key} style={{ alignItems: "center" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("compaction")}</Text>
          </View>
        );
      default:
        return null;
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: theme.colors.border, gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {onBack ? (
            <Pressable onPress={onBack} hitSlop={8} accessibilityRole="button" style={{ paddingVertical: 4, paddingRight: 4 }}>
              <Text style={{ color: theme.colors.accent, fontSize: 13 }}>{t("back")}</Text>
            </Pressable>
          ) : null}
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor }} />
          <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
            {agent.title ?? agent.id}
          </Text>
          <Text style={{ color: hostInk ?? theme.colors.foregroundMuted, fontSize: 11 }}>{host.label}</Text>
          {onOpen ? (
            <Pressable onPress={onOpen} hitSlop={8} accessibilityRole="button" style={{ paddingVertical: 4, paddingLeft: 6 }}>
              <Text style={{ color: theme.colors.accent, fontSize: 13 }}>{t("open")}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 16, gap: 12 }}
        onScroll={onScroll}
        onContentSizeChange={() => {
          // Content settles after Markdown lays out: stay at the newest message while following it.
          if (atBottomRef.current) scrollRef.current?.scrollToEnd({ animated: false });
        }}
        scrollEventThrottle={100}
      >
        {view.hasOlder ? (
          <Pressable onPress={() => void loadOlder()} accessibilityRole="button" style={{ alignItems: "center", paddingVertical: 6 }}>
            <Text style={{ color: theme.colors.accent, fontSize: 12 }}>{view.loadingOlder ? "…" : t("loadEarlier")}</Text>
          </Pressable>
        ) : null}

        {view.error ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{t("loadError")}: {view.error}</Text>
        ) : null}
        {view.loading ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12 }}>
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          </View>
        ) : view.entries.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{t("noMessages")}</Text>
        ) : (
          view.entries.map(renderEntry)
        )}
      </ScrollView>

      <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, padding: 12, gap: 8 }}>
        {sendError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{sendError}</Text> : null}
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            onKeyPress={(event) => {
              // On the web, Enter sends and Shift+Enter breaks the line, as in Paseo's own composer.
              if (Platform.OS !== "web") return;
              const native = event.nativeEvent as { key?: string; shiftKey?: boolean; isComposing?: boolean };
              if (native.isComposing || native.key !== "Enter" || native.shiftKey) return;
              event.preventDefault();
              void send();
            }}
            placeholder={t("replyPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={{
              flex: 1,
              minHeight: 40,
              maxHeight: 120,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              color: theme.colors.foreground,
              backgroundColor: theme.colors.surface1,
              fontSize: 14,
            }}
          />
          <Pressable
            onPress={() => void send()}
            disabled={sending || draft.trim().length === 0}
            accessibilityRole="button"
            style={{
              paddingHorizontal: 14,
              height: 40,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: draft.trim().length === 0 ? theme.colors.surface2 : theme.colors.accent,
            }}
          >
            <Text style={{ color: draft.trim().length === 0 ? theme.colors.foregroundMuted : theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
              {sending ? t("sending") : t("send")}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
    </KeyboardAvoidingView>
  );
}
