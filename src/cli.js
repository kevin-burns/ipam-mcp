#!/usr/bin/env node
// Entry point for `npx ipam-mcp`: serves the tools over stdio to one MCP client.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.js";

serveStdio(createServer, { onerror: (e) => console.error(`ipam-mcp: ${e.message}`) });
