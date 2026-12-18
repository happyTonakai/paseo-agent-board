import type { PluginTheme } from "@getpaseo/plugin";
import type { AgentSnapshotPayload as PaseoAgent } from "@getpaseo/protocol/messages";
import { getPaseoClient, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, copyText } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Keyboard,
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
import { agentCancelRpc, agentSetModelRpc, agentSetThinkingRpc } from "../shared/agent-rpc";
import type { SeenRecord } from "../shared/seen-rpc";
import { pluginClient } from "./client-context";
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
/** Paseo's own reading column (its `DEFAULT_CONTENT_MAX_WIDTH`), centred in a wide pane. */
const CONTENT_MAX_WIDTH = 820;
/** The reply box grows to ten lines, then scrolls: ~17px a line plus 16px of vertical padding. */
const INPUT_MIN_HEIGHT = 40;
const INPUT_MAX_HEIGHT = 10 * 17 + 16;

/** Drafts outlive the pane: switching agents and back keeps what was typed. */
const drafts = new Map<string, string>();
function draftKey(serverId: string, agentId: string): string {
  return `${serverId}/${agentId}`;
}

interface ModelChoice {
  id: string;
  label: string;
  thinkingOptions: { id: string; label: string }[];
  contextWindowMaxTokens?: number;
}

/** Copies an assistant reply; the icon turns into a check for a moment. */
function CopyButton({ text, colors, label }: { text: string; colors: PluginTheme["colors"]; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const copy = async () => {
    try {
      await copyText(text);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // The host may refuse the clipboard; the button just stays quiet.
    }
  };
  return (
    <Pressable onPress={() => void copy()} hitSlop={8} accessibilityRole="button" accessibilityLabel={label} style={{ alignSelf: "flex-start", paddingVertical: 3, marginTop: 6 }}>
      <Icon name={copied ? "Check" : "Copy"} size={14} color={copied ? colors.statusSuccess : colors.foregroundMuted} />
    </Pressable>
  );
}

function formatTokens(value: number | null): string {
  if (value === null) return "—";
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(value);
}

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
  /** True when this agent lives on the host that shows the board: only that daemon can change its model. */
  localHost?: boolean;
}

export function DetailPane({ theme, layout, host, agent, hostInk, seen, onBack, onOpen, localHost }: DetailPaneProps) {
  const { t } = useTranslation(messages);
  const [view, setView] = useState<DetailView>({ loading: true, loadingOlder: false, error: null, entries: [], hasOlder: false });
  const draftId = draftKey(host.serverId, agent.id);
  const [draft, setDraftState] = useState(() => drafts.get(draftId) ?? "");
  const [inputHeight, setInputHeight] = useState(INPUT_MIN_HEIGHT);
  const inputRef = useRef<TextInput | null>(null);

  // Grow the reply box with its content. The web measures in an animation frame, never from a
  // content-size callback during commit: a layout feedback there loops and React aborts the screen.
  const resizeInput = useCallback(() => {
    const node = inputRef.current as unknown as { style?: { height: string }; scrollHeight?: number } | null;
    if (!node?.style || typeof node.scrollHeight !== "number") return;
    const previous = node.style.height;
    node.style.height = "auto";
    const measured = node.scrollHeight;
    node.style.height = previous;
    const next = Math.min(INPUT_MAX_HEIGHT, Math.max(INPUT_MIN_HEIGHT, Math.ceil(measured)));
    setInputHeight((current) => (current === next ? current : next));
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    requestAnimationFrame(resizeInput);
    const onResize = () => requestAnimationFrame(resizeInput);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [draftId, resizeInput]);
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [choicesOpen, setChoicesOpen] = useState<"model" | "thinking" | null>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const cursorRef = useRef<TimelineCursor | null>(null);
  const epochRef = useRef<string | null>(null);
  const scrollRef = useRef<ScrollView | null>(null);
  const atBottomRef = useRef(true);
  // The KAV's layout frame is relative to the host body, which starts below the host header.
  // Tell it how far down the window it starts, or the keyboard padding falls short by that much.
  const kavRef = useRef<View>(null);
  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const measureKeyboardOffset = useCallback(() => {
    kavRef.current?.measureInWindow((_x, y) => setKeyboardOffset(y));
  }, []);
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  const changeDraft = useCallback(
    (text: string) => {
      setDraftState(text);
      if (text.length > 0) drafts.set(draftId, text);
      else drafts.delete(draftId);
      if (Platform.OS === "web") requestAnimationFrame(resizeInput);
    },
    [draftId, resizeInput],
  );

  const scrollToEnd = useCallback(() => {
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: false }), 0);
  }, []);

  // The keyboard shortens the viewport; keep the newest message in view when the composer opens.
  useEffect(() => {
    if (Platform.OS === "web") return;
    const subscription = Keyboard.addListener("keyboardDidShow", () => {
      if (atBottomRef.current) setTimeout(() => scrollToEnd(), 50);
    });
    return () => subscription.remove();
  }, [scrollToEnd]);

  useEffect(() => {
    const list = timers.current;
    return () => {
      for (const timer of list) clearTimeout(timer);
      list.length = 0;
    };
  }, []);

  // A press anywhere else closes an open picker. On the web a document listener keeps the tap
  // working underneath; on native a transparent catcher sits behind the menu.
  useEffect(() => {
    if (!choicesOpen || Platform.OS !== "web") return;
    const onPointerDown = (event: Event) => {
      const target = event.target as { closest?: (selector: string) => unknown } | null;
      if (target?.closest?.('[id^="agent-board-picker"]')) return;
      setChoicesOpen(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [choicesOpen]);

  // The provider's model list, for the model and thinking controls.
  useEffect(() => {
    let alive = true;
    setModels([]);
    setChoicesOpen(null);
    const load = async () => {
      try {
        const paseo = getPaseoClient(host.serverId);
        // A provider like "pi" with a routed model keeps both in the string; the adapter is its first segment.
        const adapter = agent.provider.split("/")[0] ?? agent.provider;
        const result = await paseo.providers.listModels(adapter);
        if (!alive) return;
        setModels(
          (result.models ?? [])
            .filter((model) => model.isSelectable !== false && typeof model.id === "string")
            .map((model) => ({
              id: model.id,
              label: model.label || model.id,
              thinkingOptions: (model.thinkingOptions ?? []).map((option) => ({ id: option.id, label: option.label || option.id })),
              contextWindowMaxTokens: model.contextWindowMaxTokens,
            })),
        );
      } catch {
        if (alive) setModels([]);
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, [host.serverId, agent.provider]);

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
    changeDraft("");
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
      setDraftState((current) => {
        const next = current.length > 0 ? `${text}\n${current}` : text;
        drafts.set(draftId, next);
        return next;
      });
    } finally {
      setSending(false);
    }
  };

  const changeModel = async (modelId: string) => {
    setChoicesOpen(null);
    const client = pluginClient();
    if (!localHost || !client) return;
    const result = await client.rpc(agentSetModelRpc, { agentId: agent.id, modelId });
    if (!result.ok) setSendError(result.error ?? "Could not change the model.");
  };

  const changeThinking = async (thinkingOptionId: string) => {
    setChoicesOpen(null);
    const client = pluginClient();
    if (!localHost || !client) return;
    const result = await client.rpc(agentSetThinkingRpc, { agentId: agent.id, thinkingOptionId });
    if (!result.ok) setSendError(result.error ?? "Could not change the thinking level.");
  };

  const running = agent.status === "running";
  const stop = useCallback(async () => {
    if (!localHost || stopping) return;
    const client = pluginClient();
    if (!client) return;
    setStopping(true);
    setSendError(null);
    try {
      const result = await client.rpc(agentCancelRpc, { agentId: agent.id });
      if (!result.ok) setSendError(result.error ?? t("stopFailed"));
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setStopping(false);
    }
  }, [agent.id, localHost, stopping, t]);

  // Escape stops the running turn, as in Paseo's own composer; an open picker closes first.
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (choicesOpen) {
        setChoicesOpen(null);
        event.preventDefault();
        return;
      }
      if (!running) return;
      event.preventDefault();
      event.stopPropagation();
      void stop();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [running, stop, choicesOpen]);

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

  const modelId = agent.runtimeInfo?.model ?? agent.model ?? null;
  const modelDef = models.find((model) => model.id === modelId) ?? null;
  const thinkingId = agent.runtimeInfo?.thinkingOptionId ?? agent.effectiveThinkingOptionId ?? agent.thinkingOptionId ?? null;
  const thinkingOptions = modelDef?.thinkingOptions ?? [];
  const usedTokens = agent.lastUsage?.contextWindowUsedTokens ?? null;
  const maxTokens = agent.lastUsage?.contextWindowMaxTokens ?? modelDef?.contextWindowMaxTokens ?? null;
  const contextPercent = usedTokens !== null && maxTokens !== null && maxTokens > 0
    ? Math.min(100, Math.round((usedTokens / maxTokens) * 100))
    : null;
  const renderPopover = (
    options: readonly { id: string; label: string }[],
    selectedId: string | null,
    onSelect: (id: string) => void,
  ) => (
    <View
      nativeID="agent-board-picker-popover"
      style={{
        position: "absolute",
        bottom: "100%",
        left: 0,
        marginBottom: 6,
        width: 260,
        maxHeight: 260,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        paddingVertical: 4,
        zIndex: 20,
        elevation: 20,
      }}
    >
      <ScrollView keyboardShouldPersistTaps="handled">
        {options.map((option) => (
          <Pressable
            key={option.id}
            onPress={() => onSelect(option.id)}
            accessibilityRole="button"
            style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: option.id === selectedId ? theme.colors.surface2 : "transparent" }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{option.label}</Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );

  // The daemon writes a compaction as a loading marker and then a completed marker. Paseo's own
  // stream replaces the loading one; show only the completed one, or one compaction reads as two.
  const supersededCompactions = useMemo(() => {
    const skip = new Set<number>();
    let seenLater = false;
    for (let i = view.entries.length - 1; i >= 0; i -= 1) {
      const item = view.entries[i]?.item;
      if (item?.type !== "compaction") continue;
      if (seenLater && item.status === "loading") skip.add(i);
      seenLater = true;
    }
    return skip;
  }, [view.entries]);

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
            <View style={{ maxWidth: "85%", backgroundColor: theme.colors.surface2, borderRadius: 14, borderTopRightRadius: 4, paddingHorizontal: 14, paddingVertical: 10 }}>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: 15, lineHeight: 21 }}>{text}</Text>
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
            <CopyButton text={text} colors={theme.colors} label={t("copy")} />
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
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {item.status === "loading" ? t("compacting") : t("compaction")}
            </Text>
          </View>
        );
      default:
        return null;
    }
  };

  return (
    <KeyboardAvoidingView keyboardVerticalOffset={keyboardOffset} style={{ flex: 1 }} behavior="padding">
    <View ref={kavRef} onLayout={measureKeyboardOffset} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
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
        contentContainerStyle={{ padding: 16 }}
        onScroll={onScroll}
        onContentSizeChange={() => {
          // Content settles after Markdown lays out: stay at the newest message while following it.
          if (atBottomRef.current) scrollRef.current?.scrollToEnd({ animated: false });
        }}
        scrollEventThrottle={100}
      >
        <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", gap: 12 }}>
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
            view.entries.map((entry, index) => (supersededCompactions.has(index) ? null : renderEntry(entry, index)))
          )}
        </View>
      </ScrollView>

      {choicesOpen && Platform.OS !== "web" ? (
        <Pressable
          onPress={() => setChoicesOpen(null)}
          accessibilityRole="button"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 19 }}
        />
      ) : null}

      <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, padding: 12, gap: 8 }}>
        <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", gap: 8 }}>
        {sendError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{sendError}</Text> : null}
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          <View nativeID="agent-board-picker-model" style={{ position: "relative" }}>
            <Pressable
              onPress={() => setChoicesOpen((current) => (current === "model" ? null : "model"))}
              disabled={!localHost || models.length === 0}
              accessibilityRole="button"
              style={{ paddingHorizontal: 8, height: 24, borderRadius: 6, backgroundColor: theme.colors.surface2, flexDirection: "row", alignItems: "center" }}
            >
              <Text style={{ color: localHost && models.length > 0 ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("model")}: {modelDef?.label ?? modelId ?? "—"}{localHost && models.length > 0 ? " ▾" : ""}
              </Text>
            </Pressable>
            {choicesOpen === "model" ? renderPopover(models, modelId, (id) => void changeModel(id)) : null}
          </View>
          {thinkingOptions.length > 0 ? (
            <View nativeID="agent-board-picker-thinking" style={{ position: "relative" }}>
              <Pressable
                onPress={() => setChoicesOpen((current) => (current === "thinking" ? null : "thinking"))}
                disabled={!localHost}
                accessibilityRole="button"
                style={{ paddingHorizontal: 8, height: 24, borderRadius: 6, backgroundColor: theme.colors.surface2, flexDirection: "row", alignItems: "center" }}
              >
                <Text style={{ color: localHost ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("thinkingLevel")}: {thinkingOptions.find((option) => option.id === thinkingId)?.label ?? thinkingId ?? "—"}{localHost ? " ▾" : ""}
                </Text>
              </Pressable>
              {choicesOpen === "thinking" ? renderPopover(thinkingOptions, thinkingId, (id) => void changeThinking(id)) : null}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {contextPercent !== null ? (
              <View style={{ width: 56, height: 3, borderRadius: 2, backgroundColor: theme.colors.border }}>
                <View style={{ width: `${contextPercent}%`, height: 3, borderRadius: 2, backgroundColor: theme.colors.accent }} />
              </View>
            ) : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("context")}: {formatTokens(usedTokens)} / {formatTokens(maxTokens)}
            </Text>
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
          <View style={{ flex: 1 }}>
            {Platform.OS === "ios" ? (
              // On iOS the text view reports content size only on layout updates, which typing
              // does not cause. An invisible copy of the draft measures the wrapped height instead.
              <Text
                pointerEvents="none"
                onLayout={(event) => {
                  const next = Math.min(INPUT_MAX_HEIGHT, Math.max(INPUT_MIN_HEIGHT, Math.ceil(event.nativeEvent.layout.height)));
                  setInputHeight((current) => (current === next ? current : next));
                }}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: 0,
                  opacity: 0,
                  fontSize: 14,
                  borderWidth: 1,
                  borderColor: "transparent",
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                }}
              >
                {draft.length > 0 ? draft : " "}
              </Text>
            ) : null}
            <TextInput
            ref={inputRef}
            value={draft}
            onChangeText={changeDraft}
            onContentSizeChange={
              Platform.OS === "android"
                ? (event) => {
                    const next = Math.min(
                      INPUT_MAX_HEIGHT,
                      Math.max(INPUT_MIN_HEIGHT, Math.ceil(event.nativeEvent.contentSize.height)),
                    );
                    setInputHeight((current) => (current === next ? current : next));
                  }
                : undefined
            }
            onKeyPress={(event) => {
              const native = event.nativeEvent as { key?: string; shiftKey?: boolean; isComposing?: boolean };
              // Escape stops a running turn from a hardware keyboard too.
              if (native.key === "Escape" && !native.isComposing) {
                if (running) {
                  event.preventDefault();
                  void stop();
                }
                return;
              }
              // On the web, Enter sends and Shift+Enter breaks the line, as in Paseo's own composer.
              if (Platform.OS !== "web") return;
              if (native.isComposing || native.key !== "Enter" || native.shiftKey) return;
              event.preventDefault();
              void send();
            }}
            placeholder={t("replyPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={{
              width: "100%",
              height: inputHeight,
              minHeight: INPUT_MIN_HEIGHT,
              maxHeight: INPUT_MAX_HEIGHT,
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
          </View>
          {running && localHost ? (
            <Pressable
              onPress={() => void stop()}
              disabled={stopping}
              accessibilityRole="button"
              accessibilityLabel={t("stop")}
              style={{
                width: 40,
                height: 40,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: theme.colors.statusDanger,
              }}
            >
              {stopping ? (
                <ActivityIndicator size="small" color={theme.colors.accentForeground} />
              ) : (
                <View style={{ width: 12, height: 12, borderRadius: 2, backgroundColor: theme.colors.accentForeground }} />
              )}
            </Pressable>
          ) : (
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
          )}
        </View>
        </View>
      </View>
    </View>
    </KeyboardAvoidingView>
  );
}
