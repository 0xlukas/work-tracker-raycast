import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import * as api from "../src/lib/api";
import { invalidateConnection, resolveConnection, setExplicitConnection, setPlistLoaderForTests } from "../src/lib/config";
import { callTool, WorkTrackerError } from "../src/lib/mcp";
import { setPreferenceValuesForTests } from "./stubs/raycast-api";

// A fake assistant server that answers like WorkTracker's (AssistantServer.swift).
let server: http.Server;
let port: number;
const KEY = "test-key";
const requests: { headers: http.IncomingHttpHeaders; body: { method: string; params: { name: string } } }[] = [];

before(async () => {
  server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.headers.authorization !== `Bearer ${KEY}`) {
        response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end("Unauthorized\n");
        return;
      }
      const message = JSON.parse(body);
      requests.push({ headers: request.headers, body: message });
      const reply = (result: unknown) =>
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result as object) }));
      switch (message.params.name) {
        case "get_overview":
          return reply({ result: { content: [{ type: "text", text: '{"today":{"worked":1.5}}' }], isError: false } });
        case "slow_tool":
          return; // never answers
        case "add_entries":
          return reply({ result: { content: [{ type: "text", text: "It overlaps 08:00–12:00." }], isError: true } });
        default:
          return reply({ error: { code: -32602, message: `Unknown tool: ${message.params.name}` } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

test("calls a tool with one JSON-RPC request and decodes its result", async () => {
  const result = await callTool<{ today: { worked: number } }>({ port, key: KEY }, "get_overview");
  assert.equal(result.today.worked, 1.5);
  const last = requests.at(-1)!;
  assert.equal(last.body.method, "tools/call");
  assert.equal(last.body.params.name, "get_overview");
  assert.equal(last.headers["content-type"], "application/json");
  assert.equal(last.headers.host, `127.0.0.1:${port}`);
  assert.equal(last.headers.origin, undefined); // WorkTracker refuses foreign origins
});

async function failure(promise: Promise<unknown>): Promise<WorkTrackerError> {
  const error = await promise.then(
    () => assert.fail("expected an error"),
    (error: unknown) => error,
  );
  assert.ok(error instanceof WorkTrackerError);
  return error;
}

test("a refused call is a tool error with WorkTracker's message", async () => {
  const error = await failure(callTool({ port, key: KEY }, "add_entries", { entries: [] }));
  assert.equal(error.kind, "tool");
  assert.equal(error.message, "It overlaps 08:00–12:00.");
});

test("a wrong key is unauthorized", async () => {
  assert.equal((await failure(callTool({ port, key: "wrong" }, "get_overview"))).kind, "unauthorized");
});

test("a tool this WorkTracker doesn't have asks for an update", async () => {
  const error = await failure(callTool({ port, key: KEY }, "no_such_tool"));
  assert.equal(error.kind, "outdated");
  assert.match(error.message, /Update WorkTracker/);
});

test("a timed-out write may still have been saved", async () => {
  const write = await failure(callTool({ port, key: KEY }, "slow_tool", {}, { write: true, timeoutMs: 100 }));
  assert.equal(write.kind, "unreachable");
  assert.equal(write.timedOut, true);
  assert.match(write.message, /may still have saved/);
  const read = await failure(callTool({ port, key: KEY }, "slow_tool", {}, { timeoutMs: 100 }));
  assert.equal(read.timedOut, true);
  assert.doesNotMatch(read.message, /saved/);
});

test("nothing listening is unreachable", async () => {
  const closed = http.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const freePort = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  const error = await failure(callTool({ port: freePort, key: KEY }, "get_overview"));
  assert.equal(error.kind, "unreachable");
  assert.equal(error.timedOut, false);
});

function plistXml(entries: { enabled?: boolean; key?: string; port?: number }): string {
  const parts: string[] = [];
  if (entries.enabled !== undefined) {
    parts.push(`<key>assistantServerEnabled</key>${entries.enabled ? "<true/>" : "<false/>"}`);
  }
  if (entries.key !== undefined) {
    parts.push(`<key>assistantServerToken</key><string>${entries.key}</string>`);
  }
  if (entries.port !== undefined) {
    parts.push(`<key>assistantServerPort</key><integer>${entries.port}</integer>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${parts.join("")}</dict></plist>`;
}

test("parallel resolveConnection calls share a single defaults read", async () => {
  let reads = 0;
  setPlistLoaderForTests(async () => {
    reads++;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return plistXml({ enabled: true, key: KEY, port });
  });
  try {
    const results = await Promise.all([resolveConnection(), resolveConnection(), resolveConnection()]);
    assert.equal(reads, 1);
    for (const connection of results) {
      assert.deepEqual(connection, { port, key: KEY });
    }
  } finally {
    setPlistLoaderForTests(undefined);
  }
});

test("stale cached key refreshes and retries once on 401", async () => {
  let reads = 0;
  let currentKey = "stale-key";
  setPlistLoaderForTests(async () => {
    reads++;
    return plistXml({ enabled: true, key: currentKey, port });
  });
  try {
    // Seed cache with the stale key.
    assert.deepEqual(await resolveConnection(), { port, key: "stale-key" });
    assert.equal(reads, 1);

    // WorkTracker rotated its key; api.getOverview() should refresh and succeed transparently.
    currentKey = KEY;
    const overview = await api.getOverview();
    assert.equal(overview.today.worked, 1.5);
    assert.equal(reads, 2);

    // Subsequent call uses the newly cached key without re-reading defaults.
    await api.getOverview();
    assert.equal(reads, 2);
  } finally {
    setPlistLoaderForTests(undefined);
  }
});

test("stale cached port refreshes and retries once on connection refused", async () => {
  const closed = http.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const deadPort = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));

  let reads = 0;
  let currentPort = deadPort;
  setPlistLoaderForTests(async () => {
    reads++;
    return plistXml({ enabled: true, key: KEY, port: currentPort });
  });
  try {
    assert.deepEqual(await resolveConnection(), { port: deadPort, key: KEY });
    currentPort = port;
    const overview = await api.getOverview();
    assert.equal(overview.today.worked, 1.5);
    assert.equal(reads, 2);
  } finally {
    setPlistLoaderForTests(undefined);
  }
});

test("connection refused throws 'off' when WorkTracker's assistant server was turned off", async () => {
  const closed = http.createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const deadPort = (closed.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));

  let enabled = true;
  setPlistLoaderForTests(async () => plistXml({ enabled, key: KEY, port: deadPort }));
  try {
    await resolveConnection();
    enabled = false;
    const error = await failure(api.getOverview());
    assert.equal(error.kind, "off");
  } finally {
    setPlistLoaderForTests(undefined);
  }
});

test("unchanged credentials after 401 rethrow unauthorized without extra retry", async () => {
  let reads = 0;
  setPlistLoaderForTests(async () => {
    reads++;
    return plistXml({ enabled: true, key: "still-wrong", port });
  });
  try {
    await resolveConnection();
    const error = await failure(api.getOverview());
    assert.equal(error.kind, "unauthorized");
    assert.equal(reads, 2);
  } finally {
    setPlistLoaderForTests(undefined);
  }
});

test("explicit connection and preference overrides bypass cache and do not refresh on 401", async () => {
  let reads = 0;
  setPlistLoaderForTests(async () => {
    reads++;
    return plistXml({ enabled: true, key: KEY, port });
  });
  try {
    setExplicitConnection({ port, key: "wrong" });
    assert.equal((await failure(api.getOverview())).kind, "unauthorized");
    assert.equal(reads, 0);
    setExplicitConnection(undefined);

    setPreferenceValuesForTests({ serverKey: "wrong-override", serverPort: String(port) });
    assert.equal((await failure(api.getOverview())).kind, "unauthorized");
    assert.equal(reads, 0);
  } finally {
    setExplicitConnection(undefined);
    setPreferenceValuesForTests({});
    invalidateConnection();
    setPlistLoaderForTests(undefined);
  }
});
