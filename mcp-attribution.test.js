import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { mountMcp, describeMcpRequest } from "./mcp-remote.js";
import { clientFromUserAgent, createRequestLog, rapidapiFromHeaders } from "./attribution.js";

const query = vi.fn();
const track = vi.fn();
const logRequest = vi.fn();
const chargeLookups = vi.fn();

function makeApp(log = logRequest) {
  const app = express();
  mountMcp(app, { pool: { query }, chargeLookups, track, logRequest: log });
  return app;
}

const rpc = (method, params = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const post = (app, body, ua) => {
  const r = request(app).post("/mcp").set("Accept", "application/json, text/event-stream").set("Content-Type", "application/json");
  if (ua) r.set("User-Agent", ua);
  return r.send(body);
};
const lastRow = async () => {
  await vi.waitFor(() => expect(logRequest).toHaveBeenCalled());
  return logRequest.mock.calls.at(-1)[0];
};

beforeEach(() => {
  for (const fn of [query, track, logRequest, chargeLookups]) fn.mockReset();
});

describe("MCP request attribution", () => {
  it("records clientInfo name and version on initialize and tracks mcp_initialize", async () => {
    const res = await post(makeApp(), rpc("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "0.1.0" },
    }), "Claude-User");

    expect(res.status).toBe(200);
    expect(await lastRow()).toMatchObject({
      channel: "mcp", mcp_method: "initialize", mcp_tool: null,
      client_name: "claude-ai", client_version: "0.1.0", user_agent: "Claude-User", status: 200, user_id: null,
    });
    expect(track).toHaveBeenCalledWith("mcp-public", "mcp_initialize", { client_name: "claude-ai", client_version: "0.1.0", authenticated: false });
  });

  it("records the tool name on tools/call and passes client info to mcp_tool_called", async () => {
    query.mockResolvedValueOnce({ rows: [{ imo: "9321483", class: "ABS", status: "Delivered" }] });
    const res = await post(makeApp(), rpc("tools/call", { name: "lookup_vessel", arguments: { imo: "9321483" } }), "Claude-User");

    expect(res.status).toBe(200);
    expect(await lastRow()).toMatchObject({ mcp_method: "tools/call", mcp_tool: "lookup_vessel", client_name: "claude", client_version: null, imo_count: 1 });
    expect(track).toHaveBeenCalledWith("mcp-public", "mcp_tool_called", { tool: "lookup_vessel", client_name: "claude", client_version: null, authenticated: false });
  });

  it("attributes authenticated batch calls to the key's user with the unique IMO count", async () => {
    query.mockResolvedValueOnce({ rows: [{ user_id: "user-uuid" }] });
    chargeLookups.mockResolvedValueOnce({ ok: true, plan: "free", limit: 100, used: 2 });
    query.mockResolvedValueOnce({ rows: [] });
    await post(makeApp(), rpc("tools/call", { name: "lookup_vessels", arguments: { imos: ["9321483", "9074729", "9321483"] } }), "openai-mcp/1.0.0")
      .set("Authorization", "Bearer placeholder-key");

    expect(await lastRow()).toMatchObject({ user_id: "user-uuid", mcp_tool: "lookup_vessels", client_name: "chatgpt", imo_count: 2 });
    expect(track).toHaveBeenCalledWith("user-uuid", "mcp_tool_called", expect.objectContaining({ client_name: "chatgpt", authenticated: true }));
  });

  it("leaves imo_count unset when a tool call is refused", async () => {
    await post(makeApp(), rpc("tools/call", { name: "lookup_vessels", arguments: { imos: ["9321483"] } }));
    const row = await lastRow();
    expect(row.mcp_tool).toBe("lookup_vessels");
    expect(row.imo_count).toBeUndefined();
  });

  it("logs rejected API keys with status 401", async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await post(makeApp(), rpc("tools/list")).set("x-api-key", "placeholder-bad-key");
    expect(await lastRow()).toMatchObject({ mcp_method: "tools/list", status: 401 });
  });

  it("serves the request when the request_log insert rejects or throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingPool = {
      query: vi.fn((sql) => (/INSERT INTO request_log/.test(sql) ? Promise.reject(new Error("db down")) : Promise.resolve({ rows: [] }))),
    };
    const log = createRequestLog(failingPool);
    const res = await post(makeApp((row) => log.write(row)), rpc("tools/call", { name: "lookup_vessel", arguments: { imo: "1234567" } }));
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(failingPool.query).toHaveBeenCalledWith(expect.stringMatching(/INSERT INTO request_log/), expect.any(Array)));

    const throwing = makeApp(() => { throw new Error("sink exploded"); });
    expect((await post(throwing, rpc("tools/list"))).status).toBe(200);
    err.mockRestore();
  });
});

describe("clientFromUserAgent", () => {
  it.each([
    ["Claude-User", "claude"],
    ["Mozilla/5.0 (compatible; Claude-User/1.0)", "claude"],
    ["openai-mcp/1.0.0", "chatgpt"],
    ["openai-mcp/1.0.0 (Codex)", "codex"],
    ["AgentReadyProbe/2.1", "crawler:agentreadyprobe"],
    ["PluginFast-bot", "crawler:pluginfast"],
    ["openapps/0.3", "crawler:openapps"],
    ["EW-Flow/1.0", "crawler:ew-flow"],
    ["curl/8.4.0", "other"],
    ["", "other"],
    [undefined, "other"],
  ])("%s -> %s", (ua, expected) => {
    expect(clientFromUserAgent(ua)).toBe(expected);
  });
});

describe("describeMcpRequest", () => {
  it("prefers clientInfo over the user agent, but only on initialize", () => {
    expect(describeMcpRequest(rpc("initialize", { clientInfo: { name: "x", version: "2" } }), "Claude-User"))
      .toMatchObject({ client_name: "x", client_version: "2" });
    expect(describeMcpRequest(rpc("tools/list", { clientInfo: { name: "x" } }), "Claude-User"))
      .toMatchObject({ client_name: "claude", client_version: null });
  });

  it("tolerates missing, malformed and batch bodies", () => {
    expect(describeMcpRequest(undefined, undefined)).toMatchObject({ mcp_method: null, client_name: "other" });
    expect(describeMcpRequest("garbage", "x")).toMatchObject({ mcp_method: null });
    expect(describeMcpRequest([rpc("tools/list"), rpc("ping")], "x").mcp_method).toBe("batch");
    expect(describeMcpRequest(rpc("tools/call", { name: 42 }), "x").mcp_tool).toBeNull();
  });
});

describe("rapidapiFromHeaders", () => {
  const headers = { "x-rapidapi-proxy-secret": "placeholder-secret", "x-rapidapi-user": "alice", "x-rapidapi-subscription": "basic" };

  it("returns the subscriber when the secret matches", () => {
    expect(rapidapiFromHeaders(headers, "placeholder-secret")).toEqual({ rapidapi_user: "alice", rapidapi_plan: "BASIC" });
  });

  it("flags a mismatch without trusting the user header", () => {
    expect(rapidapiFromHeaders(headers, "other-secret")).toEqual({ mismatch: true });
  });

  it("attributes nothing when no secret is configured", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(rapidapiFromHeaders(headers, undefined)).toBeNull();
    warn.mockRestore();
  });

  it("returns null when the header is absent", () => {
    expect(rapidapiFromHeaders({ "x-rapidapi-user": "alice" }, "placeholder-secret")).toBeNull();
  });
});

describe("PostHog MCP analytics", () => {
  function makeAnalytics() {
    const events = [];
    return { events, client: { capture: (e) => events.push(e), flush: async () => {}, shutdown: async () => {} } };
  }
  const analyticsApp = (client) => {
    const app = express();
    mountMcp(app, { pool: { query }, chargeLookups, track, logRequest, getMcpPosthog: () => client });
    return app;
  };
  const toolCall = async (events) => {
    await vi.waitFor(() => expect(events.some((e) => e.event === "$mcp_tool_call")).toBe(true));
    return events.find((e) => e.event === "$mcp_tool_call");
  };

  it("sends $mcp_tool_call without the IMO number or the result", async () => {
    const { events, client } = makeAnalytics();
    query.mockResolvedValueOnce({ rows: [{ imo: "9321483", vessel_name: "SECRET SHIP", class: "ABS", status: "Delivered" }] });
    await post(analyticsApp(client), rpc("tools/call", { name: "lookup_vessel", arguments: { imo: "9321483" } }), "Claude-User");
    expect((await toolCall(events)).properties).toMatchObject({ $mcp_tool_name: "lookup_vessel", $mcp_is_error: false });
    expect(JSON.stringify(events)).not.toMatch(/9321483|SECRET SHIP/);
  });

  it("keeps rejected input out of failed-call events", async () => {
    const { events, client } = makeAnalytics();
    await post(analyticsApp(client), rpc("tools/call", { name: "lookup_vessel", arguments: { imo: "BADIMO77" } }));
    expect((await toolCall(events)).properties.$mcp_is_error).toBe(true);
    expect(JSON.stringify(events)).not.toContain("BADIMO77");
  });

  it("identifies calls made with an API key by user id, never by the key", async () => {
    const { events, client } = makeAnalytics();
    query.mockResolvedValueOnce({ rows: [{ user_id: "user-uuid" }] });
    chargeLookups.mockResolvedValueOnce({ ok: true, plan: "free", limit: 5, used: 0 });
    await post(analyticsApp(client), rpc("tools/call", { name: "check_usage", arguments: {} })).set("x-api-key", "placeholder-key");
    expect((await toolCall(events)).distinctId).toBe("user-uuid");
    expect(JSON.stringify(events)).not.toContain("placeholder-key");
  });

  it("leaves the advertised tools unchanged", async () => {
    const { client } = makeAnalytics();
    const plain = await post(makeApp(), rpc("tools/list"));
    const instrumented = await post(analyticsApp(client), rpc("tools/list"));
    expect(instrumented.body).toEqual(plain.body);
  });
});

describe("MCP input size limit", () => {
  const batch = (n) => post(makeApp(), rpc("tools/call", { name: "lookup_vessels", arguments: { imos: Array(n).fill("9321483") } }));

  it("rejects oversized tool input before validating every element", async () => {
    const res = await batch(5000);
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toMatch(/1000/);
    expect(query).not.toHaveBeenCalled();
  });

  it("still names the 100-ship limit for slightly oversized batches", async () => {
    const res = await batch(101);
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toMatch(/100\b/);
  });
});
