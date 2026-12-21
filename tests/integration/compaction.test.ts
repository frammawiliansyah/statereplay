import { spawn } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStateReplay } from "../../src/core/StateReplay.js";
import { StateReplayClosedError, StateReplayDecryptError } from "../../src/core/errors.js";
import { createTempStorage, removeTempStorage } from "../helpers/tempDir.js";

const SECRET = "compaction-test-secret";
const childPath = fileURLToPath(new URL("./compactCrashChild.ts", import.meta.url));

const tmpDirs: string[] = [];
async function tmp(): Promise<string> {
  const dir = await createTempStorage();
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => removeTempStorage(d)));
});

const logOf = (dir: string): string => join(dir, "events.jsonl");
async function lines(dir: string): Promise<string[]> {
  return (await readFile(logOf(dir), "utf8")).split("\n").filter((l) => l.length > 0);
}
function runChild(dir: string, point: string, secret?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ["--import", "tsx", childPath, dir, point, ...(secret ? [secret] : [])];
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", () => resolve());
  });
}

async function populate(dir: string, encrypted: boolean) {
  const sr = await createStateReplay<{ n: number }>({
    storagePath: dir,
    lock: false,
    durability: "none",
    ...(encrypted ? { encrypt: true, secretKey: SECRET } : {}),
  });
  for (let i = 0; i < 20; i++) {
    await sr.setState(`id-${i % 4}`, { step: `S${i}`, status: "PROCESSING", data: { n: i } });
  }
  return sr;
}

describe.each([false, true])("integration: compaction (encrypted=%s)", (encrypted) => {
  const opts = (dir: string) => ({
    storagePath: dir,
    lock: false,
    ...(encrypted ? { encrypt: true, secretKey: SECRET } : {}),
  });

  it("compact then replay equals pre-compact state, and the log shrinks to one line per id", async () => {
    const dir = await tmp();
    const sr = await populate(dir, encrypted);
    const before = [...sr.getAllStates()];
    const res = await sr.compact();
    expect(res).toMatchObject({ eventsBefore: 20, eventsAfter: 4 });
    expect(res.bytesAfter).toBeLessThan(res.bytesBefore);
    expect(sr.getStats()).toMatchObject({ eventCount: 4, idCount: 4, compactions: 1 });
    expect(sr.getStats().logSizeBytes).toBe(res.bytesAfter);
    // 1 checkpoint line + 4 state lines = 5 physical lines.
    const compacted = (await lines(dir)).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(compacted).toHaveLength(5);
    expect(compacted[0]).toMatchObject({ v: 2, seq: 1, type: "checkpoint" });
    expect(compacted.slice(1).map((l) => l.seq)).toEqual([2, 3, 4, 5]);
    await sr.close();

    const re = await createStateReplay<{ n: number }>(opts(dir));
    expect([...re.getAllStates()]).toEqual(before);
    await re.close();
  });

  it("appends after compaction land in the new log", async () => {
    const dir = await tmp();
    const sr = await populate(dir, encrypted);
    await sr.compact();
    await sr.setState("id-0", { step: "AFTER", status: "SUCCESS" });
    await sr.setState("new", { step: "NEW", status: "PENDING" });
    await sr.close();
    const re = await createStateReplay(opts(dir));
    expect(re.getState("id-0")?.step).toBe("AFTER");
    expect(re.getState("new")?.step).toBe("NEW");
    expect(re.getStats().eventCount).toBe(6);
    await re.close();
  });

  it("writes issued concurrently with compact() are not lost", async () => {
    const dir = await tmp();
    const sr = await populate(dir, encrypted);
    const writes = Array.from({ length: 30 }, (_, i) =>
      sr.setState(`c-${i % 3}`, { step: `C${i}`, status: "PROCESSING" }),
    );
    const c = sr.compact();
    const late = sr.setState("late", { step: "LATE", status: "PENDING" });
    await Promise.all([...writes, c, late]);
    const expected = [...sr.getAllStates()];
    await sr.close();
    const re = await createStateReplay(opts(dir));
    expect([...re.getAllStates()]).toEqual(expected);
    expect(re.getState("late")?.step).toBe("LATE");
    await re.close();
  });

  it("crash before the rename leaves the old log intact and cleans the stale temp file", async () => {
    const dir = await tmp();
    await runChild(dir, "before-commit", encrypted ? SECRET : undefined);
    expect(await lines(dir)).toHaveLength(10); // old log untouched
    expect((await readdir(dir)).some((f) => f.endsWith(".compact.tmp"))).toBe(true);
    const re = await createStateReplay(opts(dir));
    expect(re.getState("a")?.step).toBe("S4");
    expect(re.getState("b")?.step).toBe("S4");
    expect((await readdir(dir)).some((f) => f.endsWith(".compact.tmp"))).toBe(false);
    await re.close();
  }, 30_000);

  it("crash right after the rename leaves the complete compacted log", async () => {
    const dir = await tmp();
    await runChild(dir, "after-commit", encrypted ? SECRET : undefined);
    // 1 checkpoint line + 2 state lines = 3 physical lines.
    expect(await lines(dir)).toHaveLength(3);
    const re = await createStateReplay(opts(dir));
    expect(re.getState("a")?.step).toBe("S4");
    expect(re.getState("b")?.step).toBe("S4");
    await re.close();
  }, 30_000);
});

describe("integration: compaction behaviours", () => {
  it("autoCompact fires past minBytes and ratio, and not before", async () => {
    const dir = await tmp();
    const sr = await createStateReplay({
      storagePath: dir,
      lock: false,
      durability: "none",
      autoCompact: { minBytes: 1, ratio: 3 },
    });
    for (let i = 0; i < 3; i++) {
      await sr.setState("x", { step: `S${i}`, status: "PROCESSING" });
    }
    expect(sr.getStats().compactions).toBe(0); // ratio 3 is not exceeded
    await sr.setState("x", { step: "S3", status: "PROCESSING" }); // 4 events / 1 id > 3
    await vi.waitFor(() => expect(sr.getStats().compactions).toBe(1));
    expect(sr.getStats().eventCount).toBe(1);
    await sr.close();
    // 1 checkpoint line + 1 state line = 2 physical lines.
    expect(await lines(dir)).toHaveLength(2);
  });

  it("autoCompact respects minBytes", async () => {
    const dir = await tmp();
    const sr = await createStateReplay({
      storagePath: dir,
      lock: false,
      durability: "none",
      autoCompact: { minBytes: 1_000_000, ratio: 1 },
    });
    for (let i = 0; i < 10; i++) {
      await sr.setState("x", { step: `S${i}`, status: "PROCESSING" });
    }
    expect(sr.getStats().compactions).toBe(0);
    await sr.close();
  });

  it("a failed compaction leaves the log usable and removes the temp file", async () => {
    const dir = await tmp();
    const sr = await populate(dir, false);
    // biome-ignore lint/suspicious/noExplicitAny: test-only access to internals
    const fm = (sr as any).fileManager;
    vi.spyOn(fm, "commitCompactTemp").mockRejectedValueOnce(new Error("disk on fire"));
    await expect(sr.compact()).rejects.toThrow("disk on fire");
    expect((await readdir(dir)).some((f) => f.endsWith(".compact.tmp"))).toBe(false);
    expect(await lines(dir)).toHaveLength(20);
    await sr.setState("id-0", { step: "OK", status: "SUCCESS" });
    expect(sr.getStats().compactions).toBe(0);
    await sr.close();
  });

  it("compact() after close() rejects", async () => {
    const dir = await tmp();
    const sr = await createStateReplay({ storagePath: dir, lock: false });
    await sr.close();
    await expect(sr.compact()).rejects.toBeInstanceOf(StateReplayClosedError);
  });

  it("compacted encrypted lines keep their AAD: tampering with one still fails replay", async () => {
    const dir = await tmp();
    const sr = await populate(dir, true);
    await sr.compact();
    await sr.close();
    const [checkpoint, l1, l2] = (await lines(dir)).map((l) => JSON.parse(l));
    await writeFile(
      logOf(dir),
      `${JSON.stringify(checkpoint)}\n${JSON.stringify({ ...l1, id: "evil" })}\n${JSON.stringify(l2)}\n`,
    );
    await expect(
      createStateReplay({
        storagePath: dir,
        lock: false,
        encrypt: true,
        secretKey: SECRET,
        tolerantReplay: false,
      }),
    ).rejects.toBeInstanceOf(StateReplayDecryptError);
  });

  it("strict mode aborts compaction on a corrupt line instead of dropping it", async () => {
    const dir = await tmp();
    const sr = await createStateReplay({
      storagePath: dir,
      lock: false,
      tolerantReplay: false,
    });
    await sr.setState("a", { step: "A", status: "PENDING" });
    const before = await readFile(logOf(dir), "utf8");
    await writeFile(logOf(dir), `${before}not json\n${before}`);
    await expect(sr.compact()).rejects.toThrow();
    expect(await readFile(logOf(dir), "utf8")).toBe(`${before}not json\n${before}`);
    await sr.close();
  });

  it("tolerant mode drops corrupt lines with a replayWarning", async () => {
    const dir = await tmp();
    const sr = await createStateReplay({ storagePath: dir, lock: false });
    await sr.setState("a", { step: "A", status: "PENDING" });
    const good = await readFile(logOf(dir), "utf8");
    await writeFile(logOf(dir), `${good}not json\n`);
    const warnings: unknown[] = [];
    sr.on("replayWarning", (w) => warnings.push(w));
    await sr.compact();
    expect(warnings).toHaveLength(1);
    const compacted = (await lines(dir)).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(compacted).toHaveLength(2);
    expect(compacted[0]).toMatchObject({ v: 2, seq: 1, type: "checkpoint" });
    expect(compacted[1]).toMatchObject({ v: 2, seq: 2, id: "a" });
    await sr.close();
  });
});
