import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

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

  // Reports the connection state without modifying any project.
  server.registerTool(
    "bridge_status",
    {
      description:
        "Check the Cloudflare server and PlayCanvas browser bridge connection status.",
      inputSchema: z.object({}),
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              server: "online",
              browserBridge: "not_configured",
              playCanvasEditor: "not_connected",
              sceneEditingEnabled: false,
              nextStep: "Configure the secure PlayCanvas browser relay.",
            },
            null,
            2,
          ),
        },
      ],
    }),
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
