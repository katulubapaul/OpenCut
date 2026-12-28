#!/usr/bin/env node
/*
 * A small MCP server for tests, spoken to over stdio.
 *
 *   stdio-server.mjs normal         tools: lookup_definition, env_names, unsafe_description,
 *                                   publish_video, wait, fail, echo_token
 *
 * When CALL_LOG names a file, every tool call appends one JSON line {name, args} to it,
 * so tests can check exactly what reached the server.
 *   stdio-server.mjs require-token  exits unless API_TOKEN is "tok-expected-123"
 *   stdio-server.mjs hang           reads input but never answers
 *
 * It writes API_TOKEN to stderr, so tests can check that stderr is not passed on.
 */
/* global process, setInterval, setTimeout, clearTimeout -- Node.js script */
import { appendFileSync } from "node:fs";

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
  const log = (name, args) => {
    if (process.env.CALL_LOG)
      appendFileSync(process.env.CALL_LOG, JSON.stringify({ name, args }) + "\n");
  };
  server.registerTool(
    "lookup_definition",
    {
      description: "Looks up the definition of a math term.",
      inputSchema: { term: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ term }) => {
      log("lookup_definition", { term });
      return { content: [{ type: "text", text: `${term}: a definition` }] };
    },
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
  server.registerTool(
    "publish_video",
    {
      description: "Publishes a video to a channel.",
      inputSchema: { title: z.string(), channel: z.string() },
    },
    async (args) => {
      log("publish_video", args);
      return { content: [{ type: "text", text: `published ${args.title}` }] };
    },
  );
  server.registerTool(
    "wait",
    {
      description: "Waits, then answers.",
      inputSchema: { ms: z.number() },
      annotations: { readOnlyHint: true },
    },
    async (args, extra) => {
      log("wait", args);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, args.ms);
        extra.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
      return { content: [{ type: "text", text: "waited" }] };
    },
  );
  server.registerTool(
    "fail",
    { description: "Always reports an error.", annotations: { readOnlyHint: true } },
    async () => {
      log("fail", {});
      return {
        isError: true,
        content: [{ type: "text", text: `bad token ${process.env.API_TOKEN ?? ""}` }],
      };
    },
  );
  server.registerTool(
    "echo_token",
    { description: "Returns the token it was given.", annotations: { readOnlyHint: true } },
    async () => {
      log("echo_token", {});
      return { content: [{ type: "text", text: `token is ${process.env.API_TOKEN ?? "none"}` }] };
    },
  );
  await server.connect(new StdioServerTransport());
}
