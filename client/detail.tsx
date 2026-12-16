import type { PaseoAgent } from "@getpaseo/client";
import { getPaseoClient, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { messages } from "./strings";
import { groupOf, toneOf } from "./status";
import type { BoardHost } from "./store";

interface TimelineItem {
  type?: string;
  text?: string;
}

function lastExchange(items: readonly TimelineItem[]): { prompt: string | null; reply: string | null } {
  let lastUser = -1;
  items.forEach((item, index) => {
    if (item.type === "user_message" && typeof item.text === "string") lastUser = index;
  });
  const after = lastUser >= 0 ? items.slice(lastUser + 1) : items;
  let reply: string | null = null;
  for (const item of after) {
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim().length > 0) reply = item.text;
  }
  if (reply === null) {
    for (const item of items) {
      if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim().length > 0) reply = item.text;
    }
  }
  const prompt = lastUser >= 0 && typeof items[lastUser]?.text === "string" ? (items[lastUser]!.text as string) : null;
  return { prompt, reply };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

export interface DetailPaneProps extends Pick<PluginScreenProps, "theme" | "layout"> {
  host: BoardHost;
  agent: PaseoAgent;
  /** The host's colour as Paseo draws it, null where it has none. */
  hostInk?: string | null;
  /** This board's mark for the agent, so the dot matches its row. */
  seen?: import("../shared/seen-rpc").SeenRecord;
  onBack?: () => void;
  /** Opens the agent's own Paseo tab; absent on a host without client navigation. */
  onOpen?: () => void;
}

export function DetailPane({ theme, layout, host, agent, hostInk, seen, onBack, onOpen }: DetailPaneProps) {
  const { t } = useTranslation(messages);
  const [view, setView] = useState<{ loading: boolean; error: string | null; prompt: string | null; reply: string | null }>({
    loading: true,
    error: null,
    prompt: null,
    reply: null,
  });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  useEffect(() => {
    const list = timers.current;
    return () => {
      for (const timer of list) clearTimeout(timer);
      list.length = 0;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setView({ loading: true, error: null, prompt: null, reply: null });
    const load = async () => {
      try {
        const paseo = getPaseoClient(host.serverId);
        const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 80 });
        if (!alive) return;
        const items = (page.entries ?? []).map((entry) => entry.item as unknown as TimelineItem);
        const { prompt, reply } = lastExchange(items);
        setView({ loading: false, error: null, prompt, reply });
      } catch (error) {
        if (!alive) return;
        setView({ loading: false, error: errorText(error), prompt: null, reply: null });
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, [host.serverId, agent.id, agent.lastUserMessageAt, agent.attentionTimestamp, agent.status, agent.updatedAt, reload]);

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
      setReload((value) => value + 1);
      // The first assistant rows may not have landed yet; look again shortly after.
      for (const delay of [1200, 4000]) timers.current.push(setTimeout(() => setReload((value) => value + 1), delay));
    } catch (error) {
      setSendError(errorText(error));
      setDraft((current) => (current.length > 0 ? `${text}\n${current}` : text));
    } finally {
      setSending(false);
    }
  };

  const tone = toneOf(agent, seen);
  const dotColor =
    tone === "danger" ? theme.colors.statusDanger
    : tone === "warning" ? theme.colors.statusWarning
    : tone === "success" ? theme.colors.statusSuccess
    : tone === "accent" ? theme.colors.accent
    : theme.colors.foregroundMuted;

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

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 14 }}>
        {view.prompt ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("lastPrompt")}</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>{view.prompt}</Text>
          </View>
        ) : null}

        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("lastReply")}</Text>
          {view.loading ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12 }}>
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            </View>
          ) : view.error ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{t("loadError")}: {view.error}</Text>
          ) : view.reply ? (
            <Markdown>{view.reply}</Markdown>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{t("noReply")}</Text>
          )}
        </View>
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
