#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { registerBerryAeTools } from './tools.js';
import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from './version.js';

async function main(): Promise<void> {
  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  registerBerryAeTools(server);

  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    try {
      await server.close();
    } catch (err) {
      console.error('[berryae-mcp] Error during shutdown:', err instanceof Error ? err.message : err);
    }
    process.exit(code);
  };

  process.once('SIGINT', () => {
    void shutdown(0);
  });
  process.once('SIGTERM', () => {
    void shutdown(0);
  });

  transport.onerror = (err) => {
    console.error('[berryae-mcp] Transport error:', err.message);
  };

  await server.connect(transport);
}

main().catch((err) => {
  console.error('[berryae-mcp] Fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
