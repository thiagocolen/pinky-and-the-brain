import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "http";
import type { AddressInfo } from "net";

/**
 * The delivery contract, exercised against the real Express app.
 *
 * A file the agent writes now leaves the service over HTTP, and the caller
 * learns it exists from the run's SSE stream. Both halves are asserted here
 * against the routes as mounted — auth, thread scoping and the frames on the
 * wire — because the client is a separate program in a separate repository and
 * this is the only place both sides of the contract are visible at once.
 */

// Hoisted alongside the `vi.mock` factory that reads it: the factory runs
// before ordinary module-level consts exist.
const { API_KEY } = vi.hoisted(() => ({ API_KEY: "test-api-key" }));

vi.mock("../../config.js", () => ({
  config: { patbaApiKey: API_KEY, anthropicApiKey: "mock", anthropicModel: "claude-sonnet-5" },
  validateConfig: () => {},
  validateApiKey: (key: string) => key === API_KEY,
  projectRoot: process.cwd(),
}));

/**
 * A stand-in for the agent: writes the files the test asks for, from inside
 * whatever run context the server established, then returns a reply. This is
 * the seam that lets the REST layer be tested without a model.
 */
const scripted = vi.hoisted(() => ({
  writes: [] as Array<{ name: string; content: string; destination?: string }>,
  delayMs: 0,
}));

vi.mock("../../agents/graph.js", async () => {
  const artifacts = await import("../../agents/artifacts.js");
  return {
    runGraphWorkflow: async (_agent: string, prompt: string, threadId: string, onProgress: any) => {
      onProgress({ threadId, node: "the-brain", status: "Starting", timestamp: "" });
      if (scripted.delayMs) await new Promise((r) => setTimeout(r, scripted.delayMs));
      for (const write of scripted.writes) artifacts.recordArtifact(write);
      onProgress({ threadId, node: "the-brain", status: "Run complete", timestamp: "" });
      return { messages: [], instructorState: { userQuestion: prompt, explanation: "Behold, Pinky." } };
    },
    checkpointer: { close: async () => {} },
  };
});

import { app } from "../../server.js";
import { __resetArtifacts, listArtifacts } from "../../agents/artifacts.js";

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  __resetArtifacts();
  scripted.writes = [];
  scripted.delayMs = 0;
});

interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  method: string,
  path: string,
  options: { apiKey?: string | null; json?: unknown } = {},
): Promise<Response> {
  const apiKey = options.apiKey === undefined ? API_KEY : options.apiKey;
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${baseUrl}${path}`,
      {
        method,
        headers: {
          ...(apiKey ? { "X-API-Key": apiKey } : {}),
          ...(options.json ? { "Content-Type": "application/json" } : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      },
    );
    req.on("error", reject);
    if (options.json) req.write(JSON.stringify(options.json));
    req.end();
  });
}

/** Reads an SSE stream to its end, returning every parsed `data:` frame. */
function readStream(path: string, apiKey: string | null = API_KEY): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const events: any[] = [];
    const req = http.request(
      `${baseUrl}${path}`,
      { method: "GET", headers: { ...(apiKey ? { "X-API-Key": apiKey } : {}), Accept: "text/event-stream" } },
      (res) => {
        let buffer = "";
        res.on("data", (chunk) => {
          buffer += chunk.toString();
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            try {
              events.push(JSON.parse(line.slice(5).trim()));
            } catch {
              /* keepalive comments and partial frames */
            }
          }
        });
        res.on("end", () => resolve(events));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Creates a thread and starts a run on it, returning both ids. */
async function startRun(): Promise<{ threadId: string; runId: string }> {
  const thread = await request("POST", "/threads");
  const threadId = JSON.parse(thread.body).thread_id;
  const run = await request("POST", `/threads/${threadId}/runs`, { json: { prompt: "write it" } });
  return { threadId, runId: JSON.parse(run.body).run_id };
}

describe("Artifact endpoints", () => {
  it("requires an API key, like every other non-health route", async () => {
    const list = await request("GET", "/threads/t1/artifacts", { apiKey: null });
    const fetch = await request("GET", "/threads/t1/artifacts/a.md", { apiKey: null });

    expect(list.status).toBe(401);
    expect(fetch.status).toBe(401);
  });

  it("serves the bytes an agent run wrote, with its hash", async () => {
    const content = "# Automata\n\nA grid and a rule — that is all.\n";
    scripted.writes = [{ name: "automata.md", content }];

    const { threadId } = await startRun();
    await vi.waitFor(() => expect(listArtifacts(threadId)).toHaveLength(1));

    const res = await request("GET", `/threads/${threadId}/artifacts/automata.md`);

    expect(res.status).toBe(200);
    expect(res.body).toBe(content);
    expect(res.headers["content-type"]).toContain("text/markdown");
    expect(res.headers["x-artifact-sha256"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("passes the caller's requested folder through as a header", async () => {
    scripted.writes = [{ name: "aimed.md", content: "x", destination: "D:/out" }];

    const { threadId } = await startRun();
    await vi.waitFor(() => expect(listArtifacts(threadId)).toHaveLength(1));

    const res = await request("GET", `/threads/${threadId}/artifacts/aimed.md`);
    expect(res.headers["x-artifact-destination"]).toBe("D:/out");
  });

  it("lists a thread's artifacts as metadata, never their bytes", async () => {
    scripted.writes = [
      { name: "one.md", content: "first" },
      { name: "two.md", content: "second" },
    ];

    const { threadId } = await startRun();
    await vi.waitFor(() => expect(listArtifacts(threadId)).toHaveLength(2));

    const res = await request("GET", `/threads/${threadId}/artifacts`);
    const { artifacts } = JSON.parse(res.body);

    expect(artifacts.map((a: any) => a.name)).toEqual(["one.md", "two.md"]);
    expect(artifacts[0]).not.toHaveProperty("content");
    expect(artifacts[0].size).toBe(5);
  });

  it("404s for an unknown name", async () => {
    const { threadId } = await startRun();
    const res = await request("GET", `/threads/${threadId}/artifacts/nothing.md`);

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error).toContain("nothing.md");
  });

  it("404s for an artifact belonging to another thread", async () => {
    scripted.writes = [{ name: "private.md", content: "not yours" }];
    const { threadId } = await startRun();
    await vi.waitFor(() => expect(listArtifacts(threadId)).toHaveLength(1));

    // Authenticated, correct filename, wrong thread. Thread scoping is what
    // stops one caller reading another's article by guessing a name.
    const other = await request("POST", "/threads");
    const otherThreadId = JSON.parse(other.body).thread_id;
    const res = await request("GET", `/threads/${otherThreadId}/artifacts/private.md`);

    expect(res.status).toBe(404);
  });
});

describe("Artifact announcements on the run stream", () => {
  it("announces a file mid-run, with metadata only", async () => {
    scripted.writes = [{ name: "live.md", content: "# Live\n" }];
    // Hold the run open long enough for the stream to attach before the write.
    scripted.delayMs = 60;

    const { threadId, runId } = await startRun();
    const events = await readStream(`/threads/${threadId}/runs/${runId}/stream`);

    const announced = events.filter((e) => e.event === "artifact");
    expect(announced).toHaveLength(1);
    expect(announced[0].artifact.name).toBe("live.md");
    expect(announced[0].artifact).not.toHaveProperty("content");
    expect(announced[0].artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists the artifacts on the completion frame, for a client that connected late", async () => {
    scripted.writes = [{ name: "missed.md", content: "# Missed\n" }];

    const { threadId, runId } = await startRun();
    await vi.waitFor(() => expect(listArtifacts(threadId)).toHaveLength(1));

    // Attaching after the run finished: the live announcement is long gone, and
    // the replayed completion is the only way this client learns of the file.
    const events = await readStream(`/threads/${threadId}/runs/${runId}/stream`);

    const complete = events.find((e) => e.event === "complete");
    expect(complete.data.artifacts.map((a: any) => a.name)).toEqual(["missed.md"]);
    expect(events.filter((e) => e.event === "artifact")).toHaveLength(0);
  });

  it("still completes normally when a run wrote nothing", async () => {
    const { threadId, runId } = await startRun();
    const events = await readStream(`/threads/${threadId}/runs/${runId}/stream`);

    const complete = events.find((e) => e.event === "complete");
    expect(complete.data.artifacts).toEqual([]);
    expect(complete.data.result.instructorState.explanation).toBe("Behold, Pinky.");
  });
});
