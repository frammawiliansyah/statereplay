// Child process for compaction.test.ts (run via tsx).
// Writes several versions per id, then SIGKILLs itself at a chosen point during compact().
//   argv[2] = storage dir, argv[3] = "before-commit" | "after-commit", argv[4] = optional secret
import { createStateReplay } from "../../src/core/StateReplay.js";

const [dir, point, secret] = process.argv.slice(2);
if (dir === undefined || point === undefined) {
  throw new Error("compactCrashChild: usage <dir> <point> [secret]");
}

const sr = await createStateReplay({
  storagePath: dir,
  durability: "fsync",
  lock: false,
  ...(secret === undefined ? {} : { encrypt: true, secretKey: secret }),
});
for (let i = 0; i < 5; i++) {
  await sr.setState("a", { step: `S${i}`, status: "PROCESSING" });
  await sr.setState("b", { step: `S${i}`, status: "PENDING" });
}

// Reach into the private FileManager to crash between the two phases of the swap.
// biome-ignore lint/suspicious/noExplicitAny: test-only access to internals
const fm = (sr as any).fileManager;
const commit = fm.commitCompactTemp.bind(fm);
fm.commitCompactTemp = async () => {
  if (point === "before-commit") {
    process.kill(process.pid, "SIGKILL");
  }
  await commit();
  process.kill(process.pid, "SIGKILL");
};
await sr.compact();
