import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createStateReplay } from "../../src/core/StateReplay.js";
import { createTempStorage, removeTempStorage } from "../helpers/tempDir.js";

const childPath = fileURLToPath(new URL("./runStepChild.ts", import.meta.url));

function runChild(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", childPath, dir], {
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", () => resolve());
  });
}

const tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => removeTempStorage(d)));
});

describe("integration: runStep crash-resume", () => {
  it("does not re-run a completed step but re-runs the step that was in flight", async () => {
    const dir = await createTempStorage();
    tmpDirs.push(dir);
    await runChild(dir);

    const sr = await createStateReplay<{ txHash: string }>({ storagePath: dir, lock: false });
    expect(sr.getIncomplete().map((e) => e.id)).toEqual(["transfer-001"]);
    expect(sr.getState("transfer-001")?.step).toBe("TWO");
    expect(sr.getHistory("transfer-001").map((p) => `${p.step}:${p.status}`)).toEqual([
      "ONE:PROCESSING",
      "ONE:SUCCESS",
      "TWO:PROCESSING",
    ]);

    let reran = 0;
    const two = await sr.runStep("transfer-001", "TWO", () => {
      reran += 1;
      return { txHash: "0xdef" };
    });
    expect(reran).toBe(1);
    expect(two.txHash).toBe("0xdef");
    expect(sr.getIncomplete()).toEqual([]);

    // A further restart sees step TWO done and runs nothing.
    await sr.close();
    const again = await createStateReplay<{ txHash: string }>({ storagePath: dir, lock: false });
    const cached = await again.runStep("transfer-001", "TWO", () => {
      throw new Error("must not run");
    });
    expect(cached.txHash).toBe("0xdef");
    await again.close();
  }, 30_000);
});
