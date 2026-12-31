import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { DurableObject, env } from "cloudflare:workers";

function createServer() {
  const server = new McpServer({
    name: "Genie Adhere PlayCanvas Bridge",
    version: "0.1.0",
  });

  // Safe connection test
  server.registerTool(
    "ping",
    {
      description: "Check whether the Genie Adhere MCP server is responding.",
      inputSchema: z.object({
        message: z.string().optional(),
      }),
    },
    async ({ message }) => ({
      content: [
        {
          type: "text",
          text: `Pong${message ? `: ${message}` : ""}`,
        },
      ],
    }),
  );

  server.registerTool(
    "bridge_pair",
    {
      description: "Create a one-time five-minute pairing code for the open Genie Adhere browser studio. Enter the returned code in the studio Integration panel.",
      inputSchema: z.object({}),
    },
    async () => {
      const id = env.STUDIO_BRIDGE.idFromName("genie-adhere-studio");
      const stub = env.STUDIO_BRIDGE.get(id);
      const response = await stub.fetch("https://bridge.internal/pair", { method: "POST" });
      const result = await response.json() as { code?: string; error?: string };
      if (!response.ok || !result.code) throw new Error(result.error ?? "Could not create a pairing code.");
      return { content: [{ type: "text", text: `Pairing code: ${result.code}\nIt expires in five minutes. Enter it in the Genie Adhere studio's Integration panel.` }] };
    },
  );

  server.registerTool(
    "bridge_status",
    {
      description: "Check whether the Genie Adhere browser studio is paired and connected.",
      inputSchema: z.object({}),
    },
    async () => {
      const id = env.STUDIO_BRIDGE.idFromName("genie-adhere-studio");
      const stub = env.STUDIO_BRIDGE.get(id);
      const response = await stub.fetch("https://bridge.internal/status");
      const result = await response.json();
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    },
  );


  async function runStudioCommand(command: "get_state" | "scene_list" | "scene_inspect" | "animation_inspect" | "animation_list" | "character_diagnostics", args: Record<string, unknown> = {}) {
    const id = env.STUDIO_BRIDGE.idFromName("genie-adhere-studio");
    const stub = env.STUDIO_BRIDGE.get(id);
    const response = await stub.fetch("https://bridge.internal/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command, args }),
    });
    const result = await response.json() as { ok?: boolean; data?: unknown; error?: string };
    if (!response.ok || !result.ok) throw new Error(result.error ?? "Studio command failed.");
    return { content: [{ type: "text" as const, text: JSON.stringify(result.data, null, 2) }] };
  }

  server.registerTool(
    "get_state",
    {
      description: "Read the current Genie Adhere studio mode, selection, camera, and asset count. Read-only; does not modify the scene.",
      inputSchema: z.object({}),
    },
    async () => runStudioCommand("get_state"),
  );
  server.registerTool(
    "scene_list",
    {
      description: "List the named scene assets, types, visibility, and positions in Genie Adhere. Read-only; does not modify the scene.",
      inputSchema: z.object({}),
    },
    async () => runStudioCommand("scene_list"),
  );
  server.registerTool(
    "scene_inspect",
    {
      description: "Inspect one scene asset by exact name or current selection. Returns world-space bounds, character rig joint positions, and a page of mesh details. Read-only; does not modify the scene.",
      inputSchema: z.object({
        name: z.string().max(120).optional(),
        offset: z.number().int().min(0).max(10000).optional(),
        limit: z.number().int().min(1).max(60).optional()
      }),
    },
    async ({ name, offset, limit }) => runStudioCommand("scene_inspect", {
      ...(name ? { name } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {})
    }),
  );
  server.registerTool(
    "animation_inspect",
    {
      description: "Read the current animation state and live character pose by exact character name or current selection. Reports idle/walking state, walk progress, expression preview, blink openness, and joint rotations. Read-only; does not modify the scene.",
      inputSchema: z.object({
        name: z.string().max(120).optional()
      }),
    },
    async ({ name }) => runStudioCommand("animation_inspect", name ? { name } : {}),
  );

  server.registerTool(
    "animation_list",
    {
      description: "List every character and its current animation state in Genie Adhere. Read-only; does not modify the scene.",
      inputSchema: z.object({}),
    },
    async () => runStudioCommand("animation_list"),
  );

  server.registerTool(
    "character_diagnostics",
    {
      description: "Run read-only structural diagnostics on a character rig, checking core joints, limbs, facial parts, mesh count, and world-space dimensions.",
      inputSchema: z.object({
        name: z.string().max(120).optional()
      }),
    },
    async ({ name }) => runStudioCommand("character_diagnostics", name ? { name } : {}),
  );

  return server;
}

const handler = createMcpHandler(createServer);

// Compare credentials without returning the expected value.
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    // Public health check; exposes no credentials or project data.
    if (url.pathname === "/healthz" && request.method === "GET") {
      return new Response("Genie Adhere MCP is online.");
    }

    // Expose only the one-time browser WebSocket handshake. Pairing-code
    // creation and status remain private to the authenticated MCP endpoint.
    if (url.pathname === "/bridge/connect" && request.method === "GET") {
      const bridgeUrl = new URL(request.url);
      bridgeUrl.pathname = "/connect";
      const id = env.STUDIO_BRIDGE.idFromName("genie-adhere-studio");
      return env.STUDIO_BRIDGE.get(id).fetch(new Request(bridgeUrl, request));
    }
    if (url.pathname.startsWith("/bridge/")) {
      return new Response("Not found.", { status: 404 });
    }

    // Only expose the MCP endpoint.
    if (url.pathname !== "/mcp") {
      return new Response("Not found.", { status: 404 });
    }

    // MCP_API_KEY must be configured as a Cloudflare secret.
    const expected = (
      env as unknown as { MCP_API_KEY?: string }
    ).MCP_API_KEY;

    const authorization = request.headers.get("Authorization") ?? "";
    const supplied = authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";

    if (
      !expected ||
      !supplied ||
      !constantTimeEqual(supplied, expected)
    ) {
      return new Response("Unauthorized.", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer realm="Genie Adhere PlayCanvas MCP"',
        },
      });
    }

    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;


interface PairingRecord { code: string; expiresAt: number; }

export class StudioBridge extends DurableObject<Env> {
  private pendingCommands = new Map<string, {
    resolve: (value: { ok: boolean; data?: unknown; error?: string }) => void;
    reject: (error: Error) => void;
  }>();
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/command" && request.method === "POST") {
      let payload: { command?: string; args?: Record<string, unknown> };
      try {
        payload = await request.json() as { command?: string; args?: Record<string, unknown> };
      } catch {
        return Response.json({ ok: false, error: "Invalid command payload." }, { status: 400 });
      }
      const command = payload.command;
      if (!command || !["get_state", "scene_list", "scene_inspect", "animation_inspect", "animation_list", "character_diagnostics"].includes(command)) {
        return Response.json({ ok: false, error: "Unsupported read-only command." }, { status: 400 });
      }
      const socket = this.ctx.getWebSockets()[0];
      if (!socket) return Response.json({ ok: false, error: "The studio browser is not connected." }, { status: 409 });
      const id = crypto.randomUUID();
      try {
        const result = await new Promise<{ ok: boolean; data?: unknown; error?: string }>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingCommands.delete(id);
            reject(new Error("The studio did not respond within eight seconds."));
          }, 8000);
          this.pendingCommands.set(id, {
            resolve: (value) => { clearTimeout(timer); resolve(value); },
            reject: (error) => { clearTimeout(timer); reject(error); },
          });
          try {
            socket.send(JSON.stringify({ type: "command", id, command, args: payload.args ?? {} }));
          } catch (error) {
            clearTimeout(timer);
            this.pendingCommands.delete(id);
            reject(error instanceof Error ? error : new Error("Could not send command to studio."));
          }
        });
        return Response.json(result, { status: result.ok ? 200 : 400 });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : "Studio command failed." }, { status: 504 });
      }
    }
    if (url.pathname === "/pair" && request.method === "POST") {
      if (this.ctx.getWebSockets().length > 0) return Response.json({ error: "The studio is already connected." }, { status: 409 });
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const bytes = new Uint8Array(8);
      crypto.getRandomValues(bytes);
      const code = Array.from(bytes, byte => alphabet[byte % alphabet.length]).join("");
      await this.ctx.storage.put("pairing", { code, expiresAt: Date.now() + 300000 } satisfies PairingRecord);
      return Response.json({ code, expiresInSeconds: 300 });
    }
    if (url.pathname === "/status" && request.method === "GET") {
      const connected = this.ctx.getWebSockets().length > 0;
      const lastSeen = await this.ctx.storage.get<number>("lastSeen");
      return Response.json({
        server: "online",
        browserBridge: connected ? "connected" : "not_connected",
        studio: connected ? "connected" : "not_connected",
        sceneEditingEnabled: false,
        lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
        nextStep: connected ? "Browser relay is paired. Scene-editing tools are not enabled yet." : "Call bridge_pair, then enter its one-time code in the studio."
      });
    }
    if (url.pathname === "/connect" && request.method === "GET") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("WebSocket upgrade required.", { status: 426 });
      const origin = request.headers.get("Origin");
      const allowedOrigin = "https://genie-adhere-playcanvas.genie-adhere.workers.dev";
      if (origin !== allowedOrigin) return new Response("Origin not allowed.", { status: 403 });

      const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const attemptKey = `bridge-attempts:${clientIp}`;
      const attempts = await this.ctx.storage.get<{ count: number; windowEndsAt: number; blockedUntil?: number }>(attemptKey);
      const now = Date.now();
      if (attempts?.blockedUntil && attempts.blockedUntil > now) {
        return new Response("Too many pairing attempts. Try again later.", { status: 429 });
      }
      if (attempts?.windowEndsAt && attempts.windowEndsAt <= now) {
        await this.ctx.storage.delete(attemptKey);
      }

      const supplied = (url.searchParams.get("code") ?? "").toUpperCase();
      const record = await this.ctx.storage.get<PairingRecord>("pairing");
      if (!record || record.expiresAt < now || supplied !== record.code) {
        const current = attempts?.windowEndsAt && attempts.windowEndsAt > now ? attempts : { count: 0, windowEndsAt: now + 600000 };
        const count = current.count + 1;
        await this.ctx.storage.put(attemptKey, {
          count,
          windowEndsAt: current.windowEndsAt,
          ...(count >= 5 ? { blockedUntil: now + 600000 } : {}),
        });
        return new Response("Pairing code is invalid or expired.", { status: 401 });
      }
      if (this.ctx.getWebSockets().length > 0) return new Response("A studio browser is already connected.", { status: 409 });
      await this.ctx.storage.delete(attemptKey);
      await this.ctx.storage.delete("pairing");
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ role: "studio" });
      await this.ctx.storage.put("lastSeen", Date.now());
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Not found.", { status: 404 });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    try {
      const data = JSON.parse(message) as { type?: string; id?: string; ok?: boolean; data?: unknown; error?: string };
      if (data.type === "result" && typeof data.id === "string") {
        const pending = this.pendingCommands.get(data.id);
        if (pending) {
          this.pendingCommands.delete(data.id);
          pending.resolve({ ok: data.ok === true, data: data.data, error: data.error });
        }
        return;
      }
      if (data.type === "ping") {
        await this.ctx.storage.put("lastSeen", Date.now());
        socket.send(JSON.stringify({ type: "pong", at: Date.now() }));
      }
    } catch {
      socket.send(JSON.stringify({ type: "error", message: "Invalid bridge message." }));
    }
  }

  async webSocketClose(_socket: WebSocket, _code: number, _reason: string) {
    // Cloudflare has already closed the socket before invoking this callback.
  }

  async webSocketError(socket: WebSocket) {
    socket.close(1011, "Bridge connection error.");
  }
}
