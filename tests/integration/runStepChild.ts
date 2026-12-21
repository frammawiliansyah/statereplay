// Child process for run-step.test.ts (run via tsx).
// Completes step ONE via runStep, then SIGKILLs itself in the middle of step TWO's side effect.
import { createStateReplay } from "../../src/core/StateReplay.js";

const dir = process.argv[2];
if (dir === undefined) {
  throw new Error("runStepChild: missing storage directory argument");
}

const sr = await createStateReplay<{ txHash: string }>({
  storagePath: dir,
  durability: "fsync",
  lock: false,
});
await sr.runStep("transfer-001", "ONE", () => ({ txHash: "0xabc" }));
await sr.runStep("transfer-001", "TWO", () => {
  process.kill(process.pid, "SIGKILL");
  return { txHash: "never" };
});
