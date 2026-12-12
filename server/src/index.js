// Health Bridge – serwer MCP z danymi z Samsung Health (przez Health Connect i aplikację HC Webhook),
// działający na Cloudflare Workers z bazą D1.
//
//  POST /ingest            – HC Webhook wysyła dane (nagłówek Authorization: Bearer <SECRET>)
//  POST /ingest/<SECRET>   – to samo, z tokenem w adresie
//  POST /mcp/<SECRET>      – endpoint MCP (Streamable HTTP) dla konektora w claude.ai
//  GET  /health            – czy serwer działa i kiedy była ostatnia synchronizacja
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { D1Store } from "./store.js";
import { registerTools } from "./tools.js";

const MAX_BODY = 30 * 1024 * 1024;
let schemaReady = null;

function json(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

function safeEqual(a, b) {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const secret = env.SECRET ?? "";
    if (secret.length < 24) return json(500, { error: "SECRET is not configured" });

    const store = new D1Store(env.DB);
    schemaReady ??= store.init().catch((e) => {
      schemaReady = null;
      throw e;
    });
    await schemaReady;

    const url = new URL(request.url);
    try {
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        return json(200, { ok: true, ...(await store.meta()) });
      }

      const ingest = url.pathname.match(/^\/ingest(?:\/([^/]+))?\/?$/);
      if (ingest) {
        if (request.method !== "POST") return json(405, { error: "Method not allowed" });
        const ok = ingest[1]
          ? safeEqual(ingest[1], secret)
          : safeEqual(request.headers.get("authorization") ?? "", `Bearer ${secret}`);
        if (!ok) return json(401, { error: "Unauthorized" });
        const text = await request.text();
        if (text.length > MAX_BODY) return json(413, { error: "Payload too large" });
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return json(400, { error: "Invalid JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return json(400, { error: "Expected JSON object" });
        const counts = await store.ingest(body);
        console.log("ingest", JSON.stringify(counts));
        return json(200, { ok: true, counts });
      }

      const mcp = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
      if (mcp) {
        if (!safeEqual(mcp[1], secret)) return json(404, { error: "Not found" });
        if (request.method !== "POST") {
          return json(405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
        }
        const server = new McpServer({ name: "samsung-health", version: "1.0.0" });
        registerTools(server, store);
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await server.connect(transport);
        return await transport.handleRequest(request);
      }

      return json(404, { error: "Not found" });
    } catch (err) {
      console.error(err);
      return json(500, { error: String(err?.message ?? err) });
    }
  },
};
