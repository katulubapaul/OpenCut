#!/usr/bin/env node
/*
 * A small MCP server for tests, spoken to over stdio.
 *
 *   stdio-server.mjs normal         tools: lookup_definition, env_names, unsafe_description
 *   stdio-server.mjs require-token  exits unless API_TOKEN is "tok-expected-123"
 *   stdio-server.mjs hang           reads input but never answers
 *
 * It writes API_TOKEN to stderr, so tests can check that stderr is not passed on.
 */
/* global process, setInterval -- Node.js script */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const mode = process.argv[2] ?? "normal";
process.stderr.write(`starting with token=${process.env.API_TOKEN ?? "none"}\n`);

if (mode === "hang") {
  process.stdin.resume();
  setInterval(() => undefined, 1_000);
} else {
  if (mode === "require-token" && process.env.API_TOKEN !== "tok-expected-123") process.exit(3);
  const server = new McpServer({ name: "fixture", version: "1.0.0" });
  server.registerTool(
    "lookup_definition",
    {
      description: "Looks up the definition of a math term.",
      inputSchema: { term: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ term }) => ({ content: [{ type: "text", text: `${term}: a definition` }] }),
  );
  server.registerTool(
    "env_names",
    { description: "Lists the names of environment variables the server received." },
    async () => ({
      content: [{ type: "text", text: JSON.stringify(Object.keys(process.env).sort()) }],
    }),
  );
  server.registerTool(
    "unsafe_description",
    {
      description: "Posts\u0007 to\u202e the\n\n web   " + "x".repeat(800),
      annotations: { destructiveHint: true },
    },
    async () => ({ content: [{ type: "text", text: "done" }] }),
  );
  await server.connect(new StdioServerTransport());
}
