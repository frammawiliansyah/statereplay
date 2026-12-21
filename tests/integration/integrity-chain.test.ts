import { randomBytes } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CryptoUtil } from "../../src/core/CryptoUtil.js";
import { StateReplay, createStateReplay } from "../../src/core/StateReplay.js";
import { StateReplayValidationError } from "../../src/core/errors.js";
import { createTempStorage, removeTempStorage } from "../helpers/tempDir.js";

const SECRET = "integrity-chain-secret";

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
const metaOf = (dir: string): string => join(dir, "meta.json");

async function readLines(dir: string): Promise<string[]> {
  return (await readFile(logOf(dir), "utf8")).split("\n").filter((l) => l.length > 0);
}

describe("integration: log integrity chain", () => {
  it("writes schemaVersion 2 in meta.json and chains entries with monotonic seq and hash", async () => {
    const dir = await tmp();
    const sr = await createStateReplay({ storagePath: dir, lock: false });
    await sr.setState("j1", { step: "INIT", status: "PENDING" });
    await sr.setState("j1", { step: "PAY", status: "PROCESSING" });
    await sr.setState("j1", { step: "PAY", status: "SUCCESS" });
    await sr.close();

    const meta = JSON.parse(await readFile(metaOf(dir), "utf8"));
    expect(meta.schemaVersion).toBe(2);

    const parsed = (await readLines(dir)).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.map((e) => e.v)).toEqual([2, 2, 2]);
    expect(parsed.map((e) => e.seq)).toEqual([1, 2, 3]);
    for (const entry of parsed) {
      expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("detects a deleted middle line (strict throws, tolerant warns and stops trusting post-gap lines)", async () => {
    const dir = await tmp();
    const a = await createStateReplay({ storagePath: dir, lock: false });
    await a.setState("j1", { step: "S1", status: "PENDING" });
    await a.setState("j1", { step: "S2", status: "PROCESSING" });
    await a.setState("j1", { step: "S3", status: "SUCCESS" });
    await a.close();

    const lines = await readLines(dir);
    await writeFile(logOf(dir), `${lines[0]}\n${lines[2]}\n`);

    await expect(
      createStateReplay({ storagePath: dir, lock: false, tolerantReplay: false }),
    ).rejects.toBeInstanceOf(StateReplayValidationError);

    const tolerant = new StateReplay({ storagePath: dir, lock: false });
    const warnings: Array<{ lineNumber: number; message: string; fatal: boolean }> = [];
    tolerant.on("replayWarning", (w) => warnings.push(w));
    await tolerant.init();
    expect(tolerant.getState("j1")?.step).toBe("S1");
    expect(warnings.some((w) => w.message.includes("gap"))).toBe(true);
    await tolerant.close();
  });

  it("detects a deleted first line", async () => {
    const dir = await tmp();
    const a = await createStateReplay({ storagePath: dir, lock: false });
    await a.setState("j1", { step: "S1", status: "PENDING" });
    await a.setState("j1", { step: "S2", status: "SUCCESS" });
    await a.close();

    const [, second] = await readLines(dir);
    await writeFile(logOf(dir), `${second}\n`);

    await expect(
      createStateReplay({ storagePath: dir, lock: false, tolerantReplay: false }),
    ).rejects.toBeInstanceOf(StateReplayValidationError);
  });

  it("detects duplicated lines (strict throws, tolerant skips duplicate and keeps valid tail)", async () => {
    const dir = await tmp();
    const a = await createStateReplay({ storagePath: dir, lock: false });
    await a.setState("j1", { step: "S1", status: "PENDING" });
    await a.setState("j2", { step: "S2", status: "SUCCESS" });
    await a.close();

    const [l1, l2] = await readLines(dir);
    await writeFile(logOf(dir), `${l1}\n${l1}\n${l2}\n`);

    await expect(
      createStateReplay({ storagePath: dir, lock: false, tolerantReplay: false }),
    ).rejects.toBeInstanceOf(StateReplayValidationError);

    const tolerant = new StateReplay({ storagePath: dir, lock: false });
    const warnings: Array<{ message: string }> = [];
    tolerant.on("replayWarning", (w) => warnings.push(w));
    await tolerant.init();
    expect(tolerant.getState("j1")?.step).toBe("S1");
    expect(tolerant.getState("j2")?.step).toBe("S2");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("duplicate or out-of-order");
    await tolerant.close();
  });

  it("detects reordered lines in both plaintext and encrypted logs", async () => {
    for (const encrypt of [false, true]) {
      const dir = await tmp();
      const opts = {
        storagePath: dir,
        lock: false,
        ...(encrypt ? { encrypt: true, secretKey: SECRET } : {}),
      };
      const a = await createStateReplay(opts);
      await a.setState("j1", { step: "S1", status: "PENDING" });
      await a.setState("j1", { step: "S2", status: "PROCESSING" });
      await a.setState("j1", { step: "S3", status: "SUCCESS" });
      await a.close();

      const [l1, l2, l3] = await readLines(dir);
      await writeFile(logOf(dir), `${l1}\n${l3}\n${l2}\n`);

      await expect(createStateReplay({ ...opts, tolerantReplay: false })).rejects.toBeInstanceOf(
        StateReplayValidationError,
      );
    }
  });

  it("detects modified plaintext body, forged hash, and extra injected field", async () => {
    const mutations: Array<(entry: Record<string, unknown>) => Record<string, unknown>> = [
      (e) => ({
        ...e,
        payload: { ...(e.payload as Record<string, unknown>), status: "SUCCESS" },
      }),
      (e) => ({ ...e, hash: "f".repeat(64) }),
      (e) => ({ ...e, extra: true }),
    ];
    for (const mutate of mutations) {
      const dir = await tmp();
      const a = await createStateReplay({ storagePath: dir, lock: false });
      await a.setState("j1", { step: "S1", status: "PROCESSING" });
      await a.setState("j2", { step: "S2", status: "PENDING" });
      await a.close();

      const [l1, l2] = (await readLines(dir)).map((l) => JSON.parse(l) as Record<string, unknown>);
      await writeFile(logOf(dir), `${JSON.stringify(mutate(l1 ?? {}))}\n${JSON.stringify(l2)}\n`);

      await expect(
        createStateReplay({ storagePath: dir, lock: false, tolerantReplay: false }),
      ).rejects.toBeInstanceOf(StateReplayValidationError);

      const tolerant = new StateReplay({ storagePath: dir, lock: false });
      const warnings: Array<{ message: string }> = [];
      tolerant.on("replayWarning", (w) => warnings.push(w));
      await tolerant.init();
      expect(tolerant.getState("j1")).toBeUndefined();
      expect(tolerant.getState("j2")).toBeUndefined();
      expect(warnings.length).toBeGreaterThanOrEqual(1);
      await tolerant.close();
    }
  });

  it("uses HMAC-SHA256 when secretKey is set without encrypt", async () => {
    const dir = await tmp();
    const a = await createStateReplay({
      storagePath: dir,
      lock: false,
      secretKey: SECRET,
    });
    await a.setState("j1", { step: "S1", status: "PENDING" });
    await a.close();

    // Opening with the right key succeeds.
    const ok = await createStateReplay({
      storagePath: dir,
      lock: false,
      secretKey: SECRET,
      tolerantReplay: false,
    });
    expect(ok.getState("j1")?.step).toBe("S1");
    await ok.close();

    // Wrong key or missing key fails chain verification.
    await expect(
      createStateReplay({
        storagePath: dir,
        lock: false,
        secretKey: "wrong-secret",
        tolerantReplay: false,
      }),
    ).rejects.toBeInstanceOf(StateReplayValidationError);
    await expect(
      createStateReplay({
        storagePath: dir,
        lock: false,
        tolerantReplay: false,
      }),
    ).rejects.toBeInstanceOf(StateReplayValidationError);
  });

  it("detects deleted lines in an encrypted log", async () => {
    const dir = await tmp();
    const opts = { storagePath: dir, lock: false, encrypt: true, secretKey: SECRET };
    const a = await createStateReplay(opts);
    await a.setState("j1", { step: "INIT", status: "PENDING" });
    await a.setState("j1", { step: "PAY", status: "PROCESSING" });
    await a.setState("j1", { step: "PAY", status: "SUCCESS" });
    await a.close();

    const [l1, , l3] = await readLines(dir);
    await writeFile(logOf(dir), `${l1}\n${l3}\n`);

    await expect(createStateReplay({ ...opts, tolerantReplay: false })).rejects.toBeInstanceOf(
      StateReplayValidationError,
    );
  });

  it("opens a legacy v1 plaintext log, starts chaining on next append, and rejects v1 downgrade after v2", async () => {
    const dir = await tmp();
    const meta = {
      format: "statereplay",
      schemaVersion: 1,
      createdAt: Date.now(),
      kdfSalt: randomBytes(16).toString("base64"),
    };
    await writeFile(metaOf(dir), `${JSON.stringify(meta)}\n`);
    const v1Line = JSON.stringify({
      v: 1,
      id: "legacy-1",
      ts: 1000,
      payload: { step: "OLD", status: "SUCCESS" },
    });
    await writeFile(logOf(dir), `${v1Line}\n`);

    const sr = await createStateReplay({ storagePath: dir, lock: false, tolerantReplay: false });
    expect(sr.getState("legacy-1")?.step).toBe("OLD");
    await sr.setState("new-1", { step: "NEW", status: "PENDING" });
    await sr.setState("new-2", { step: "NEW2", status: "SUCCESS" });
    await sr.close();

    const rawLines = (await readLines(dir)).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rawLines.map((e) => e.v)).toEqual([1, 2, 2]);
    expect(rawLines[1]?.seq).toBe(1);
    expect(rawLines[2]?.seq).toBe(2);

    // Reopening verifies legacy prefix + chained suffix.
    const re = await createStateReplay({ storagePath: dir, lock: false, tolerantReplay: false });
    expect(re.getState("legacy-1")?.step).toBe("OLD");
    expect(re.getState("new-1")?.step).toBe("NEW");
    expect(re.getState("new-2")?.step).toBe("NEW2");
    await re.close();

    // Injecting a v1 line after v2 entries must fail as a downgrade.
    const injected = JSON.stringify({
      v: 1,
      id: "downgrade",
      ts: 2000,
      payload: { step: "EVIL", status: "SUCCESS" },
    });
    await appendFile(logOf(dir), `${injected}\n`);
    await expect(
      createStateReplay({ storagePath: dir, lock: false, tolerantReplay: false }),
    ).rejects.toBeInstanceOf(StateReplayValidationError);
  });

  it("opens a legacy v1 encrypted log and upgrades it to v2 chain on compaction", async () => {
    const dir = await tmp();
    const salt = randomBytes(16);
    const meta = {
      format: "statereplay",
      schemaVersion: 1,
      createdAt: Date.now(),
      kdfSalt: salt.toString("base64"),
    };
    await writeFile(metaOf(dir), `${JSON.stringify(meta)}\n`);
    const key = CryptoUtil.resolveKey(SECRET, salt);
    const ts = 1000;
    const blob = CryptoUtil.encrypt(
      JSON.stringify({ step: "OLD_ENC", status: "SUCCESS" }),
      key,
      CryptoUtil.aad(1, "legacy-enc", ts),
    );
    const v1Enc = JSON.stringify({
      v: 1,
      id: "legacy-enc",
      ts,
      enc: true,
      alg: "aes-256-gcm",
      iv: blob.iv,
      tag: blob.tag,
      data: blob.data,
    });
    await writeFile(logOf(dir), `${v1Enc}\n`);

    const sr = await createStateReplay({
      storagePath: dir,
      lock: false,
      encrypt: true,
      secretKey: SECRET,
      tolerantReplay: false,
    });
    expect(sr.getState("legacy-enc")?.step).toBe("OLD_ENC");
    await sr.compact();
    await sr.close();

    const upgradedMeta = JSON.parse(await readFile(metaOf(dir), "utf8"));
    expect(upgradedMeta.schemaVersion).toBe(2);
    expect(upgradedMeta.kdfSalt).toBe(meta.kdfSalt);

    const compacted = (await readLines(dir)).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(compacted).toHaveLength(2);
    expect(compacted[0]).toMatchObject({ v: 2, seq: 1, type: "checkpoint" });
    expect(compacted[1]).toMatchObject({ v: 2, seq: 2, id: "legacy-enc", enc: true });

    const re = await createStateReplay({
      storagePath: dir,
      lock: false,
      encrypt: true,
      secretKey: SECRET,
      tolerantReplay: false,
    });
    expect(re.getState("legacy-enc")?.step).toBe("OLD_ENC");
    await re.close();
  });

  it("compaction rewrites chain from checkpoint line, continues chaining on append, and detects checkpoint tampering", async () => {
    const dir = await tmp();
    const opts = { storagePath: dir, lock: false, encrypt: true, secretKey: SECRET };
    const sr = await createStateReplay(opts);
    await sr.setState("a", { step: "S1", status: "PENDING" });
    await sr.setState("a", { step: "S2", status: "SUCCESS" });
    await sr.setState("b", { step: "B1", status: "PROCESSING" });
    await sr.compact();
    await sr.setState("c", { step: "C1", status: "COMPLETED" });
    await sr.close();

    const after = (await readLines(dir)).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(after).toHaveLength(4); // checkpoint + a + b + c
    expect(after[0]).toMatchObject({ v: 2, seq: 1, type: "checkpoint" });
    expect(after.slice(1).map((e) => e.seq)).toEqual([2, 3, 4]);

    // Deleting checkpoint line breaks replay.
    await writeFile(
      logOf(dir),
      `${after
        .slice(1)
        .map((e) => JSON.stringify(e))
        .join("\n")}\n`,
    );
    await expect(createStateReplay({ ...opts, tolerantReplay: false })).rejects.toBeInstanceOf(
      StateReplayValidationError,
    );

    // Tampering with checkpoint hash breaks replay.
    const tamperedCp = { ...after[0], hash: "a".repeat(64) };
    await writeFile(
      logOf(dir),
      `${[tamperedCp, ...after.slice(1)].map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    await expect(createStateReplay({ ...opts, tolerantReplay: false })).rejects.toBeInstanceOf(
      StateReplayValidationError,
    );

    // Putting a checkpoint mid-log breaks replay.
    await writeFile(
      logOf(dir),
      `${[after[0], after[0], ...after.slice(1)].map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    await expect(createStateReplay({ ...opts, tolerantReplay: false })).rejects.toBeInstanceOf(
      StateReplayValidationError,
    );
  });
});
