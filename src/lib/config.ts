import { getPreferenceValues } from "@raycast/api";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_PORT, WorkTrackerError, type Connection } from "./mcp";

const run = promisify(execFile);

/** The installed WorkTracker's bundle ID, which is also its preferences domain. */
export const WORKTRACKER_BUNDLE_ID = "com.worktracker.app";

export interface AssistantDefaults {
  enabled: boolean;
  key: string | undefined;
  port: string | undefined;
}

const TARGET_KEYS = new Set(["assistantServerEnabled", "assistantServerToken", "assistantServerPort"]);

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
    switch (body) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const codePoint = body.startsWith("#x")
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
        return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      }
    }
  });
}

/**
 * Parse WorkTracker's assistant server keys from an XML plist produced by
 * `/usr/bin/defaults export com.worktracker.app -`. Only top-level `<dict>` keys are read.
 */
export function parsePlistDefaults(xml: string): AssistantDefaults {
  const result: AssistantDefaults = { enabled: false, key: undefined, port: undefined };
  const rootMatch = /<dict(?:\s[^>]*)?(?<!\/)>/.exec(xml);
  if (!rootMatch) return result;

  const tagPattern = /<!--[\s\S]*?-->|<(\/?)([A-Za-z0-9_-]+)(?:\s[^>]*)?(\/?)>/g;
  tagPattern.lastIndex = rootMatch.index + rootMatch[0].length;

  let depth = 0;
  let currentKey: string | undefined;
  let match: RegExpExecArray | null;

  while ((match = tagPattern.exec(xml)) !== null) {
    const [, closing, tag, selfClosing] = match;
    if (!tag) continue;

    if (closing) {
      if (tag === "dict" || tag === "array") {
        if (depth === 0) break;
        depth--;
      }
      continue;
    }

    if (tag === "dict" || tag === "array") {
      if (depth === 0) currentKey = undefined;
      if (!selfClosing) depth++;
      continue;
    }

    if (depth > 0) continue;

    if (tag === "key") {
      if (selfClosing) {
        currentKey = undefined;
        continue;
      }
      const closeIndex = xml.indexOf("</key>", tagPattern.lastIndex);
      if (closeIndex === -1) break;
      const keyName = unescapeXml(xml.slice(tagPattern.lastIndex, closeIndex));
      currentKey = TARGET_KEYS.has(keyName) ? keyName : undefined;
      tagPattern.lastIndex = closeIndex + "</key>".length;
      continue;
    }

    const activeKey = currentKey;
    currentKey = undefined;

    if (selfClosing) {
      if (activeKey === "assistantServerEnabled" && tag === "true") result.enabled = true;
      continue;
    }

    const closeTag = `</${tag}>`;
    const closeIndex = xml.indexOf(closeTag, tagPattern.lastIndex);
    if (closeIndex === -1) break;
    const rawValue = xml.slice(tagPattern.lastIndex, closeIndex);
    tagPattern.lastIndex = closeIndex + closeTag.length;

    if (!activeKey) continue;
    const value = unescapeXml(rawValue).trim();
    if (activeKey === "assistantServerEnabled") {
      if ((tag === "integer" || tag === "string") && value === "1") result.enabled = true;
    } else if (activeKey === "assistantServerToken") {
      if (tag === "string" && value !== "") result.key = value;
    } else if (activeKey === "assistantServerPort") {
      if ((tag === "integer" || tag === "string") && value !== "") result.port = value;
    }
  }

  return result;
}

async function exportDefaultsPlist(): Promise<string | undefined> {
  try {
    const { stdout } = await run("/usr/bin/defaults", ["export", WORKTRACKER_BUNDLE_ID, "-"], {
      timeout: 5_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return undefined; // Missing domain or unreadable.
  }
}

type PlistLoader = () => Promise<string | undefined>;
let plistLoader: PlistLoader = exportDefaultsPlist;

/** Replace the defaults plist reader in unit tests; call with `undefined` to restore. */
export function setPlistLoaderForTests(loader?: PlistLoader) {
  plistLoader = loader ?? exportDefaultsPlist;
  invalidateConnection();
}

/** A port as WorkTracker accepts it (it ignores anything outside 1024–65535). */
export function parsePort(text: string | undefined): number | undefined {
  if (!text || !/^\d+$/.test(text.trim())) return undefined;
  const port = Number(text.trim());
  return port >= 1024 && port <= 65535 ? port : undefined;
}

/**
 * The extension's override of WorkTracker's port and key, for another build such as a
 * test build. Both together or neither: a port alone would send the installed app's key
 * to whatever listens there. Values are trimmed, as typed into Raycast's preferences.
 */
export function parseOverride(serverKey: string | undefined, serverPort: string | undefined): Connection | undefined {
  const key = serverKey?.trim() ?? "";
  const portText = serverPort?.trim() ?? "";
  if (!key && !portText) return undefined;
  if (!key || !portText) {
    throw new WorkTrackerError(
      "Set both Assistant Key and Port in the extension's preferences, or leave both empty to use WorkTracker's own.",
      "server",
    );
  }
  const port = parsePort(portText);
  if (port === undefined) {
    throw new WorkTrackerError(
      `The port "${portText}" in the extension's preferences isn't valid. Use 1024–65535, or leave it empty.`,
      "server",
    );
  }
  return { port, key };
}

/** As before: a view makes several calls at once; this only covers that burst. */
const CACHE_MS = 5_000;

let explicit: Connection | undefined;
let cached: { connection: Connection; at: number } | undefined;
let inFlight: Promise<Connection> | undefined;
let generation = 0;
function sameConnection(a: Connection, b: Connection): boolean {
  return a.port === b.port && a.key === b.key;
}

function readOverride(): Connection | undefined {
  const preferences = getPreferenceValues<Preferences>();
  return parseOverride(preferences.serverKey, preferences.serverPort);
}

/** True when an explicit connection or extension preference override is active. */
export function isFixedConnection(): boolean {
  return Boolean(explicit || readOverride());
}

/** Use exactly this connection, never WorkTracker's preferences (for the live tests). */
export function setExplicitConnection(connection: Connection | undefined) {
  explicit = connection;
  generation++;
  cached = undefined;
  inFlight = undefined;
}

/** Clear cached default connection state (all caches when `ifMatches` is omitted). */
export function invalidateConnection(ifMatches?: Connection) {
  if (!ifMatches) {
    generation++;
    cached = undefined;
    inFlight = undefined;
    return;
  }
  if (cached && sameConnection(cached.connection, ifMatches)) {
    cached = undefined;
  }
}

/**
 * Where WorkTracker's assistant server listens and its key. Read from WorkTracker's own
 * preferences (read only), unless the extension's preferences override both.
 */
export async function resolveConnection(options?: { force?: boolean }): Promise<Connection> {
  if (explicit) return explicit;
  const override = readOverride();
  if (override) return override;

  // Kept in memory only (never on disk): the key isn't copied anywhere else.
  if (!options?.force && cached && Date.now() - cached.at < CACHE_MS) return cached.connection;

  // Parallel calls on mount share a single `defaults export` read.
  if (inFlight) return inFlight;

  const currentGen = generation;
  const request = readDefaultsConnection()
    .then((connection) => {
      if (currentGen === generation) {
        cached = { connection, at: Date.now() };
      }
      return connection;
    })
    .finally(() => {
      if (inFlight === request) inFlight = undefined;
    });
  inFlight = request;
  return request;
}

async function readDefaultsConnection(): Promise<Connection> {
  const xml = await plistLoader();
  const { enabled, key, port } = xml ? parsePlistDefaults(xml) : { enabled: false, key: undefined, port: undefined };
  if (!enabled || !key) {
    throw new WorkTrackerError(
      "Turn on WorkTracker › Settings › Assistants › “Let AI assistants use Work Tracker”.",
      "off",
    );
  }
  return { port: parsePort(port) ?? DEFAULT_PORT, key };
}
