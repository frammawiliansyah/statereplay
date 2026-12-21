import { randomBytes } from "node:crypto";
import { CURRENT_SCHEMA_VERSION } from "../../src/core/FileManager.js";
import type { ReplayLine, StorageBackend, StorageMeta } from "../../src/core/StorageBackend.js";
import { StateReplayLockError, StateReplayValidationError } from "../../src/core/errors.js";

/** Durable-in-process state shared across backend instances to simulate a reopen. */
export interface MemoryStore {
  lines: string[];
  meta?: StorageMeta;
  locked: boolean;
}

export function createMemoryStore(): MemoryStore {
  return { lines: [], locked: false };
}

/** In-memory StorageBackend for tests. Single-writer lock, atomic replace, no I/O. */
export class MemoryBackend implements StorageBackend {
  private lockHeld = false;

  constructor(private readonly store: MemoryStore = createMemoryStore()) {}

  async ensureStorage(): Promise<void> {
    this.store.meta ??= {
      format: "statereplay",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      createdAt: Date.now(),
      kdfSalt: randomBytes(16).toString("base64"),
    };
  }

  async getMeta(): Promise<StorageMeta> {
    if (this.store.meta === undefined) {
      throw new Error("meta not initialised");
    }
    return { ...this.store.meta };
  }

  async updateSchemaVersion(version: number): Promise<void> {
    const meta = await this.getMeta();
    if (meta.schemaVersion < version) {
      this.store.meta = { ...meta, schemaVersion: version };
    }
  }

  async acquireLock(): Promise<void> {
    if (this.store.locked) {
      throw new StateReplayLockError("memory store is locked by another instance");
    }
    this.store.locked = true;
    this.lockHeld = true;
  }

  async cleanupStaleCompaction(): Promise<void> {}

  async appendLine(line: string): Promise<void> {
    if (line.includes("\n")) {
      throw new StateReplayValidationError(
        "Refusing to append a log line containing a newline character",
      );
    }
    this.store.lines.push(line);
  }

  async drainWrites(): Promise<void> {}

  async *replayLines(): AsyncGenerator<ReplayLine> {
    const snapshot = [...this.store.lines];
    for (let i = 0; i < snapshot.length; i++) {
      yield {
        lineNumber: i + 1,
        raw: snapshot[i] as string,
        isLast: i === snapshot.length - 1,
        truncated: false,
      };
    }
  }

  async byteSize(): Promise<number> {
    let size = 0;
    for (const line of this.store.lines) {
      size += Buffer.byteLength(line, "utf8") + 1;
    }
    return size;
  }

  async replaceLog(lines: Iterable<string>): Promise<void> {
    const next: string[] = [];
    for (const line of lines) {
      if (line.includes("\n")) {
        throw new StateReplayValidationError(
          "Refusing to write a log line containing a newline character",
        );
      }
      next.push(line);
    }
    this.store.lines = next;
  }

  async close(): Promise<void> {
    if (this.lockHeld) {
      this.lockHeld = false;
      this.store.locked = false;
    }
  }
}
