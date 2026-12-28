import { randomBytes } from "node:crypto";

/*
 * Credential storage. Project data, server records, logs, and events only ever hold a
 * reference such as `secret:mcp-3f2a…`; the value lives in a SecretStore and is read
 * only when a connection is opened.
 */

export interface SecretStore {
  get(ref: string): Promise<string | undefined>;
  set(ref: string, value: string): Promise<void>;
  delete(ref: string): Promise<void>;
}

export function newSecretRef(prefix = "mcp"): string {
  return `secret:${prefix}-${randomBytes(16).toString("hex")}`;
}

/** Keeps Credentials in memory only. For tests, or when no OS store is available. */
export class MemorySecretStore implements SecretStore {
  readonly #values = new Map<string, string>();

  public get(ref: string): Promise<string | undefined> {
    return Promise.resolve(this.#values.get(ref));
  }

  public set(ref: string, value: string): Promise<void> {
    this.#values.set(ref, value);
    return Promise.resolve();
  }

  public delete(ref: string): Promise<void> {
    this.#values.delete(ref);
    return Promise.resolve();
  }

  /** Number of stored values, for tests. */
  public get size(): number {
    return this.#values.size;
  }
}

interface KeyringEntry {
  getPassword(): string | null | undefined;
  setPassword(value: string): void;
  deletePassword(): boolean | void;
}

/**
 * The operating-system credential store (macOS Keychain, Windows Credential Manager,
 * Secret Service on Linux) through `@napi-rs/keyring`, loaded on first use.
 */
export class KeyringSecretStore implements SecretStore {
  readonly #service: string;
  #entryClass: Promise<new (service: string, account: string) => KeyringEntry> | null = null;

  public constructor(service = "OpenCut") {
    this.#service = service;
  }

  async #entry(ref: string): Promise<KeyringEntry> {
    this.#entryClass ??= import("@napi-rs/keyring").then(
      (module) => module.Entry as unknown as new (service: string, account: string) => KeyringEntry,
    );
    const Entry = await this.#entryClass;
    return new Entry(this.#service, ref);
  }

  public async get(ref: string): Promise<string | undefined> {
    try {
      return (await this.#entry(ref)).getPassword() ?? undefined;
    } catch {
      return undefined;
    }
  }

  public async set(ref: string, value: string): Promise<void> {
    (await this.#entry(ref)).setPassword(value);
  }

  public async delete(ref: string): Promise<void> {
    try {
      (await this.#entry(ref)).deletePassword();
    } catch {
      // Already gone.
    }
  }
}
