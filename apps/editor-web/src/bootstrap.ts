import { createEventClient, type WebSocketFactory } from "./api/event-client.js";
import { createServiceClient, type ServiceClient } from "./api/service-client.js";
import type { CommandRegistry } from "./commands/command-registry.js";
import { createCoreCommandRegistry, type CommandContext } from "./commands/core-commands.js";
import type { LaunchConfig } from "./launch-config.js";
import { createEditorStore, type EditorStore } from "./store/editor-store.js";

export interface EditorApp {
  client: ServiceClient;
  store: EditorStore;
  registry: CommandRegistry<CommandContext>;
}

export interface EditorAppOptions {
  fetch?: typeof globalThis.fetch;
  createSocket?: WebSocketFactory;
}

/** Wires the service client, reconnecting event client, store, and command registry. */
export function createEditorApp(config: LaunchConfig, options: EditorAppOptions = {}): EditorApp {
  const client = createServiceClient({
    baseUrl: config.serviceBaseUrl,
    sessionToken: config.sessionToken,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const store = createEditorStore({
    client,
    connectEvents: (projectId, handlers) => {
      const events = createEventClient({
        projectId,
        endpoint: client.eventsEndpoint(projectId),
        ...handlers,
        ...(options.createSocket === undefined ? {} : { createSocket: options.createSocket }),
      });
      events.start();
      return events;
    },
  });
  return { client, store, registry: createCoreCommandRegistry() };
}
