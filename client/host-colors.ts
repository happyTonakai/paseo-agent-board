import { NativeModules, TurboModuleRegistry } from "react-native";
import { useSyncExternalStore } from "react";

/** Where Paseo keeps each configured host's appearance (Settings > Hosts). */
const REGISTRY_KEY = "@paseo:daemon-registry";
/** Paseo changes that list in its own settings, with no event a plugin can see. */
const POLL_MS = 3_000;

/** Paseo's host colour names (`IDENTITY_COLOR_NAMES`); "none" draws the neutral badge. */
export const HOST_COLOR_NAMES = ["violet", "sky", "emerald", "orange", "pink", "indigo", "teal", "red", "amber", "blue"] as const;

/** Paseo's host colours as text or a dot, on its light and dark schemes. */
const HOST_FOREGROUND: Record<(typeof HOST_COLOR_NAMES)[number], { light: string; dark: string }> = {
  violet: { light: "#6d49b5", dark: "#a392d5" },
  sky: { light: "#3d6985", dark: "#6aa6ce" },
  emerald: { light: "#3e6e5d", dark: "#6cae96" },
  orange: { light: "#845838", dark: "#cc8f64" },
  pink: { light: "#974168", dark: "#d87da3" },
  indigo: { light: "#5251c2", dark: "#9299d5" },
  teal: { light: "#3e6d6c", dark: "#6cacab" },
  red: { light: "#9c4243", dark: "#d88381" },
  amber: { light: "#716239", dark: "#b29d64" },
  blue: { light: "#39649e", dark: "#7ba1d5" },
};

/** The ink of a host's colour on this scheme; null where Paseo has no colour for it. */
export function hostInk(colors: ReadonlyMap<string, string>, serverId: string, dark: boolean): string | null {
  const name = colors.get(serverId) as (typeof HOST_COLOR_NAMES)[number] | undefined;
  const entry = name ? HOST_FOREGROUND[name] : undefined;
  return entry ? (dark ? entry.dark : entry.light) : null;
}

/** A theme's surface is what says which scheme this board is on. */
export function isDarkSurface(color: string): boolean {
  const hex = color.trim().replace(/^#/, "");
  const normalized =
    hex.length === 3 ? hex.split("").map((part) => part + part).join("") : hex.length === 8 ? hex.slice(0, 6) : hex;
  if (!/^[0-9a-f]{6}$/i.test(normalized)) return false;
  const value = parseInt(normalized, 16);
  const red = (value >> 16) & 255;
  const green = (value >> 8) & 255;
  const blue = value & 255;
  return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255 < 0.5;
}

type NativeStorage = {
  multiGet(keys: string[], done: (errors: unknown[] | null | undefined, values: [string, string | null][] | undefined) => void): void;
};

/** The host's AsyncStorage module, as Paseo's own settings are persisted on native. */
function nativeStorage(): NativeStorage | null {
  try {
    const storage = (TurboModuleRegistry?.get?.("RNCAsyncStorage") ?? NativeModules.RNCAsyncStorage) as NativeStorage | null;
    return storage && typeof storage.multiGet === "function" ? storage : null;
  } catch {
    return null;
  }
}

function parse(raw: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!Array.isArray(decoded)) return out;
  for (const entry of decoded) {
    if (!entry || typeof entry !== "object") continue;
    const { serverId, appearance } = entry as { serverId?: unknown; appearance?: { color?: unknown } };
    if (typeof serverId !== "string" || !serverId.trim()) continue;
    const color = appearance && typeof appearance === "object" ? appearance.color : undefined;
    if (typeof color === "string" && (HOST_COLOR_NAMES as readonly string[]).includes(color)) out.set(serverId.trim(), color);
  }
  return out;
}

let colors: ReadonlyMap<string, string> = new Map();
let colorsKey = "";
const listeners = new Set<() => void>();
let poll: ReturnType<typeof setInterval> | null = null;
/** Each read gets a number; only the newest one may apply, so a slow read cannot put back stale colours. */
let reads = 0;

function set(next: Map<string, string>): void {
  const key = JSON.stringify([...next].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
  if (key === colorsKey) return;
  colorsKey = key;
  colors = next;
  for (const listener of listeners) listener();
}

function readNow(): Promise<void> {
  const read = ++reads;
  const apply = (raw: string | null) => {
    if (read === reads) set(parse(raw));
  };
  try {
    const storage = (globalThis as { localStorage?: { getItem(key: string): string | null } }).localStorage;
    if (storage && typeof storage.getItem === "function") {
      apply(storage.getItem(REGISTRY_KEY));
      return Promise.resolve();
    }
  } catch {
    // Blocked storage: the board keeps its neutral badges.
    return Promise.resolve();
  }
  const storage = nativeStorage();
  if (!storage) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      storage.multiGet([REGISTRY_KEY], (errors, values) => {
        // iOS passes an array of errors, Android one WritableMap: any of them keeps the colours already read.
        const failed = Array.isArray(errors) ? errors.length > 0 : Boolean(errors);
        if (failed) {
          resolve();
          return;
        }
        const row = Array.isArray(values) ? values.find((each) => Array.isArray(each) && each[0] === REGISTRY_KEY) : undefined;
        if (row) apply(typeof row[1] === "string" ? row[1] : null);
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (poll === null) {
    void readNow();
    poll = setInterval(() => void readNow(), POLL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && poll !== null) {
      clearInterval(poll);
      poll = null;
      // An in-flight read must not notify a later mount with what it read.
      reads += 1;
    }
  };
}

function snapshot(): ReadonlyMap<string, string> {
  return colors;
}

/** Each host's colour as this device set it in Paseo, re-read while a board shows. */
export function useHostColors(): ReadonlyMap<string, string> {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
