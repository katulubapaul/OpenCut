import { isAbsolute } from "node:path";

import type { McpTransportV1 } from "@opencut/contracts";

import { MIN_SECRET_LENGTH } from "./redaction.js";

/*
 * Checks a server's transport before it is stored or started.
 *
 * - stdio: an absolute executable path, started without a shell, with arguments as an
 *   array. Environment variables that change how programs load code are refused.
 * - http: `https:` URLs, or `http:` only for this computer (127.0.0.1, ::1, localhost).
 *   URLs may not carry user names or passwords; Credentials go in secret headers.
 *   Headers that the transport controls are refused.
 */

export class McpConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "McpConfigError";
  }
}

const BLOCKED_ENV =
  /^(LD_|DYLD_)|^(NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|RUBYOPT|BASH_ENV|ENV)$/;
const BLOCKED_HEADERS = new Set([
  "host",
  "content-length",
  "content-type",
  "connection",
  "transfer-encoding",
  "upgrade",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "cookie",
  "origin",
]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

export function validateTransport(
  transport: McpTransportV1,
  secretValues: readonly string[] = [],
): void {
  for (const value of secretValues) {
    if (value.length < MIN_SECRET_LENGTH) {
      throw new McpConfigError(
        `Credentials must be at least ${String(MIN_SECRET_LENGTH)} characters long.`,
      );
    }
  }
  if (transport.type === "stdio") {
    if (!isAbsolute(transport.command)) {
      throw new McpConfigError(
        "The server command must be the full path to a program, such as /usr/local/bin/my-server.",
      );
    }
    if (transport.cwd !== null && !isAbsolute(transport.cwd)) {
      throw new McpConfigError("The working folder must be a full path.");
    }
    for (const name of [...Object.keys(transport.env), ...Object.keys(transport.secretEnv)]) {
      if (BLOCKED_ENV.test(name))
        throw new McpConfigError(
          `The environment variable ${name} is not allowed for MCP servers.`,
        );
    }
    const duplicate = Object.keys(transport.env).find((name) => name in transport.secretEnv);
    if (duplicate !== undefined)
      throw new McpConfigError(`The environment variable ${duplicate} is set twice.`);
    return;
  }
  let url: URL;
  try {
    url = new URL(transport.url);
  } catch {
    throw new McpConfigError("The server address is not a valid URL.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new McpConfigError(
      "Do not put a user name or password in the address. Add it as a secret header instead.",
    );
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  ) {
    throw new McpConfigError(
      "Remote MCP servers must use https. Plain http is allowed only for servers on this computer.",
    );
  }
  if (url.hash !== "") throw new McpConfigError("The server address may not contain a # fragment.");
  const names = [...Object.keys(transport.headers), ...Object.keys(transport.secretHeaders)].map(
    (name) => name.toLowerCase(),
  );
  for (const name of names) {
    if (BLOCKED_HEADERS.has(name))
      throw new McpConfigError(`The header ${name} is set by OpenCut and cannot be configured.`);
  }
  if (new Set(names).size !== names.length) throw new McpConfigError("A header is set twice.");
}

/** Where tool inputs go, in words shown to the Creator. */
export function describeDestination(transport: McpTransportV1): {
  destination: string;
  location: "local" | "remote";
} {
  if (transport.type === "stdio") {
    const program = transport.command.split(/[\\/]/).at(-1) ?? transport.command;
    return { destination: `This computer (${program})`, location: "local" };
  }
  const url = new URL(transport.url);
  const local = LOOPBACK_HOSTS.has(url.hostname);
  return {
    destination: local ? `This computer (${url.host})` : url.host,
    location: local ? "local" : "remote",
  };
}
