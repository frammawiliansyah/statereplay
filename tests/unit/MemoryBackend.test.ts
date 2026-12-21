import { describe, expect, it } from "vitest";
import { createStateReplayWithBackend } from "../../src/core/StateReplay.js";
import {
  StateReplayDecryptError,
  StateReplayLockError,
  StateReplayValidationError,
} from "../../src/core/errors.js";
import { MemoryBackend, createMemoryStore } from "../helpers/MemoryBackend.js";

const OPTS = { storagePath: "unused-memory" } as const;

describe("StateReplay on an in-memory StorageBackend", () => {
  it("sets state and restores it after reopening on the same store", async () => {
    const store = createMemoryStore();
    const a = await createStateReplayWithBackend(OPTS, new MemoryBackend(store));
    await a.setState("j1", { step: "INIT", status: "PENDING" });
    await a.setState("j1", { step: "PAY", status: "SUCCESS" });
    await a.setState("j2", { step: "INIT", status: "PENDING" });
    await a.close();

    const b = await createStateReplayWithBackend(OPTS, new MemoryBackend(store));
    expect(b.getState("j1")?.step).toBe("PAY");
    expect(b.getState("j2")?.status).toBe("PENDING");
    await b.close();
  });

  it("enforces the single-writer lock and releases it on close", async () => {
    const store = createMemoryStore();
    const a = await createStateReplayWithBackend(OPTS, new MemoryBackend(store));
    await expect(
      createStateReplayWithBackend(OPTS, new MemoryBackend(store)),
    ).rejects.toBeInstanceOf(StateReplayLockError);
    await a.close();
    const b = await createStateReplayWithBackend(OPTS, new MemoryBackend(store));
    await b.close();
  });

  it("compacts to the latest entry per id and survives a reopen", async () => {
    const store = createMemoryStore();
    const a = await createStateReplayWithBackend(OPTS, new MemoryBackend(store));
    for (let i = 0; i < 5; i++) {
      await a.setState("a", { step: `S${i}`, status: "PROCESSING" });
      await a.setState("b", { step: `S${i}`, status: "PENDING" });
    }
    const res = await a.compact();
    expect(res.eventsBefore).toBe(10);
    expect(res.eventsAfter).toBe(2);
    await a.setState("c", { step: "NEW", status: "PENDING" });
    await a.close();

    const b = await createStateReplayWithBackend(OPTS, new MemoryBackend(store));
    expect(b.getState("a")?.step).toBe("S4");
    expect(b.getState("b")?.step).toBe("S4");
    expect(b.getState("c")?.step).toBe("NEW");
    expect(store.meta?.schemaVersion).toBe(2);
    await b.close();
  });

  it("encrypts payloads at rest and fails closed on the wrong key", async () => {
    const store = createMemoryStore();
    const enc = { ...OPTS, encrypt: true, secretKey: "memory-secret" };
    const a = await createStateReplayWithBackend(enc, new MemoryBackend(store));
    await a.setState("j1", { step: "SECRET-STEP", status: "PENDING" });
    await a.close();
    expect(store.lines.join("\n")).not.toContain("SECRET-STEP");

    const b = await createStateReplayWithBackend(enc, new MemoryBackend(store));
    expect(b.getState("j1")?.step).toBe("SECRET-STEP");
    await b.close();

    await expect(
      createStateReplayWithBackend(
        { ...enc, secretKey: "wrong-secret", tolerantReplay: false },
        new MemoryBackend(store),
      ),
    ).rejects.toBeInstanceOf(StateReplayDecryptError);
  });

  it("chains entries and detects a deleted middle line in strict mode", async () => {
    const store = createMemoryStore();
    const opts = { ...OPTS, secretKey: "memory-secret" };
    const a = await createStateReplayWithBackend(opts, new MemoryBackend(store));
    await a.setState("j1", { step: "S1", status: "PENDING" });
    await a.setState("j1", { step: "S2", status: "PROCESSING" });
    await a.setState("j1", { step: "S3", status: "SUCCESS" });
    await a.close();

    const parsed = store.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.map((e) => e.seq)).toEqual([1, 2, 3]);

    store.lines = [store.lines[0] as string, store.lines[2] as string];
    await expect(
      createStateReplayWithBackend({ ...opts, tolerantReplay: false }, new MemoryBackend(store)),
    ).rejects.toBeInstanceOf(StateReplayValidationError);
    expect(store.locked).toBe(false);
  });
});
