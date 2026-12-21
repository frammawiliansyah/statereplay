import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createStateReplayMiddleware } from "../../src/express/index.js";
import { createStateReplay } from "../../src/index.js";
import { createTempStorage, removeTempStorage } from "../helpers/tempDir.js";

const tmpDirs: string[] = [];
async function tmp(): Promise<string> {
  const dir = await createTempStorage();
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => removeTempStorage(d)));
});

function startServer(
  app: ReturnType<typeof express>,
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, close: () => new Promise<void>((res) => server.close(() => res())) });
    });
  });
}

describe("integration: express middleware", { timeout: 30_000 }, () => {
  it("serves health, states, states/:id (+404), and the dashboard", async () => {
    const replay = await createStateReplay({
      storagePath: await tmp(),
      lock: false,
      durability: "none",
    });
    await replay.setState("job-1", { step: "INIT", status: "PROCESSING", data: { n: 1 } });
    await replay.setState("job-2", { step: "DONE", status: "SUCCESS" });

    const app = express();
    app.use(createStateReplayMiddleware(replay));
    const { port, close } = await startServer(app);
    const base = `http://127.0.0.1:${port}/_statereplay`;

    const health = await fetch(`${base}/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    expect(health.ready).toBe(true);
    expect(health.eventCount).toBe(2);
    expect(health.idCount).toBe(2);

    const states = await fetch(`${base}/states`).then((r) => r.json());
    expect(Object.keys(states.states).sort()).toEqual(["job-1", "job-2"]);
    expect(states.states["job-1"].status).toBe("PROCESSING");

    const one = await fetch(`${base}/states/job-1`).then((r) => r.json());
    expect(one.id).toBe("job-1");
    expect(one.state.step).toBe("INIT");

    const missing = await fetch(`${base}/states/does-not-exist`);
    expect(missing.status).toBe(404);

    const dash = await fetch(`${base}/dashboard`);
    expect(dash.status).toBe(200);
    expect(dash.headers.get("content-type")).toContain("text/html");
    expect(await dash.text()).toContain("StateReplay");

    // An unrelated path falls through to Express (default 404).
    const other = await fetch(`http://127.0.0.1:${port}/something-else`);
    expect(other.status).toBe(404);

    await close();
    await replay.close();
  });

  it("returns 404 for the dashboard when disabled", async () => {
    const replay = await createStateReplay({
      storagePath: await tmp(),
      lock: false,
      durability: "none",
    });
    const app = express();
    app.use(createStateReplayMiddleware(replay, { enableDashboard: false }));
    const { port, close } = await startServer(app);

    const dash = await fetch(`http://127.0.0.1:${port}/_statereplay/dashboard`);
    expect(dash.status).toBe(404);
    // Other endpoints still work.
    const health = await fetch(`http://127.0.0.1:${port}/_statereplay/health`).then((r) =>
      r.json(),
    );
    expect(health.ok).toBe(true);

    await close();
    await replay.close();
  });

  it("honours a custom basePath", async () => {
    const replay = await createStateReplay({
      storagePath: await tmp(),
      lock: false,
      durability: "none",
    });
    await replay.setState("a", { step: "S", status: "PENDING" });
    const app = express();
    app.use(createStateReplayMiddleware(replay, { basePath: "/_admin/sr" }));
    const { port, close } = await startServer(app);

    const health = await fetch(`http://127.0.0.1:${port}/_admin/sr/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    // The default basePath is no longer mounted.
    const def = await fetch(`http://127.0.0.1:${port}/_statereplay/health`);
    expect(def.status).toBe(404);
    await close();
    await replay.close();
  });

  it("answers 400 (not 500) for a malformed percent-escape in :id", async () => {
    const replay = await createStateReplay({
      storagePath: await tmp(),
      lock: false,
      durability: "none",
    });
    const app = express();
    app.use(createStateReplayMiddleware(replay));
    const { port, close } = await startServer(app);
    const res = await fetch(`http://127.0.0.1:${port}/_statereplay/states/%`);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid id encoding");
    // No stack trace / filesystem paths leaked.
    expect(JSON.stringify(body)).not.toContain("at ");
    await close();
    await replay.close();
  });

  it("bounds /states and reports the total", async () => {
    const replay = await createStateReplay({
      storagePath: await tmp(),
      lock: false,
      durability: "none",
    });
    for (let i = 0; i < 12; i++) {
      await replay.setState(`job-${i}`, { step: "S", status: "PENDING" });
    }
    const app = express();
    app.use(createStateReplayMiddleware(replay));
    const { port, close } = await startServer(app);
    const res = await fetch(`http://127.0.0.1:${port}/_statereplay/states?limit=5`);
    const body = await res.json();
    expect(Object.keys(body.states)).toHaveLength(5);
    expect(body.total).toBe(12);
    expect(body.returned).toBe(5);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    await close();
    await replay.close();
  });

  it("does not capture a sibling route sharing the basePath prefix", async () => {
    const replay = await createStateReplay({
      storagePath: await tmp(),
      lock: false,
      durability: "none",
    });
    const app = express();
    app.use(createStateReplayMiddleware(replay));
    app.get("/_statereplay_admin/ping", (_req, res) => {
      res.json({ pong: true });
    });
    const { port, close } = await startServer(app);
    const res = await fetch(`http://127.0.0.1:${port}/_statereplay_admin/ping`);
    expect(res.status).toBe(200);
    expect((await res.json()).pong).toBe(true);
    await close();
    await replay.close();
  });

  describe("authorize option", () => {
    it("denies every endpoint with a generic 403 when it returns false", async () => {
      const replay = await createStateReplay({
        storagePath: await tmp(),
        lock: false,
        durability: "none",
      });
      await replay.setState("job-1", {
        step: "INIT",
        status: "PROCESSING",
        data: { apiKey: "s3cr3t-value" },
      });

      const app = express();
      app.use(createStateReplayMiddleware(replay, { authorize: () => false }));
      const { port, close } = await startServer(app);
      const base = `http://127.0.0.1:${port}/_statereplay`;

      for (const path of ["/health", "/states", "/states/job-1", "/dashboard"]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(403);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        const body = await res.text();
        // Generic body only: no state, no ids, no stack.
        expect(body).toBe('{"error":"forbidden"}');
        expect(body).not.toContain("s3cr3t-value");
        expect(body).not.toContain("job-1");
        expect(body).not.toContain("at ");
      }

      await close();
      await replay.close();
    });

    it("receives the request, allows on true, and stays out of the way otherwise", async () => {
      const replay = await createStateReplay({
        storagePath: await tmp(),
        lock: false,
        durability: "none",
      });
      await replay.setState("job-1", { step: "INIT", status: "SUCCESS" });

      let calls = 0;
      let seenPath: string | undefined;
      const app = express();
      app.use(
        createStateReplayMiddleware(replay, {
          authorize: (req) => {
            calls++;
            seenPath = req.path;
            return req.get("x-dashboard-key") === "open-sesame";
          },
        }),
      );
      const { port, close } = await startServer(app);
      const base = `http://127.0.0.1:${port}/_statereplay`;

      const denied = await fetch(`${base}/states/job-1`);
      expect(denied.status).toBe(403);

      const allowed = await fetch(`${base}/states/job-1`, {
        headers: { "x-dashboard-key": "open-sesame" },
      });
      expect(allowed.status).toBe(200);
      expect((await allowed.json()).state.step).toBe("INIT");
      expect(seenPath).toBe("/_statereplay/states/job-1");

      // Requests the middleware does not own never reach the authorizer.
      const callsSoFar = calls;
      const elsewhere = await fetch(`http://127.0.0.1:${port}/elsewhere`);
      expect(elsewhere.status).toBe(404);
      const post = await fetch(`${base}/health`, { method: "POST" });
      expect(post.status).toBe(404);
      expect(calls).toBe(callsSoFar);

      await close();
      await replay.close();
    });

    it("fails closed when authorize throws synchronously", async () => {
      const replay = await createStateReplay({
        storagePath: await tmp(),
        lock: false,
        durability: "none",
      });
      const app = express();
      app.use(
        createStateReplayMiddleware(replay, {
          authorize: () => {
            throw new Error("token lookup failed for /home/framma/.ssh/id_rsa");
          },
        }),
      );
      const { port, close } = await startServer(app);

      const res = await fetch(`http://127.0.0.1:${port}/_statereplay/health`);
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).toBe('{"error":"forbidden"}');
      expect(body).not.toContain("token lookup failed");
      expect(body).not.toContain("/home/");
      expect(body).not.toContain("at ");

      await close();
      await replay.close();
    });

    it("awaits async decisions: true serves, false and rejection deny with 403", async () => {
      const replay = await createStateReplay({
        storagePath: await tmp(),
        lock: false,
        durability: "none",
      });
      await replay.setState("job-1", { step: "INIT", status: "SUCCESS" });

      const okApp = express();
      okApp.use(
        createStateReplayMiddleware(replay, {
          authorize: async () => {
            await new Promise((r) => setTimeout(r, 5));
            return true;
          },
        }),
      );
      const falseApp = express();
      falseApp.use(createStateReplayMiddleware(replay, { authorize: async () => false }));
      const rejectApp = express();
      rejectApp.use(
        createStateReplayMiddleware(replay, {
          authorize: async () => {
            throw new Error("session store unreachable");
          },
        }),
      );
      const servers = [
        await startServer(okApp),
        await startServer(falseApp),
        await startServer(rejectApp),
      ];

      const [okRes, falseRes, rejectRes] = await Promise.all(
        servers.map(({ port }) => fetch(`http://127.0.0.1:${port}/_statereplay/dashboard`)),
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toContain("StateReplay");

      expect(falseRes.status).toBe(403);
      expect(await falseRes.text()).toBe('{"error":"forbidden"}');

      expect(rejectRes.status).toBe(403);
      const body = await rejectRes.text();
      expect(body).toBe('{"error":"forbidden"}');
      expect(body).not.toContain("session store unreachable");

      await Promise.all(servers.map((s) => s.close()));
      await replay.close();
    });
  });
});
