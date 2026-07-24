import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "crypto";

import {
  __resetArtifacts,
  artifactEvents,
  deliveryMode,
  getArtifact,
  listArtifacts,
  recordArtifact,
  runContext,
  setDeliveryMode,
} from "../../agents/artifacts.js";

/** Records inside a run context, the way a tool call does. */
function inRun<T>(threadId: string, fn: () => T, runId?: string): T {
  return runContext.run({ threadId, runId }, fn);
}

describe("Delivery mode", () => {
  afterEach(() => __resetArtifacts());

  it("defaults to local, so the CLI and MCP paths keep writing real local files", () => {
    expect(deliveryMode()).toBe("local");
  });

  it("is set by the entry point rather than inferred", () => {
    setDeliveryMode("remote");
    expect(deliveryMode()).toBe("remote");
  });
});

describe("recordArtifact", () => {
  beforeEach(() => __resetArtifacts());
  afterEach(() => __resetArtifacts());

  it("stores content, size and a sha256 of the bytes", () => {
    const content = "# Title\n\nBody.\n";
    const meta = inRun("t1", () => recordArtifact({ name: "a.md", content }));

    expect(meta?.size).toBe(Buffer.byteLength(content, "utf-8"));
    expect(meta?.sha256).toBe(createHash("sha256").update(content, "utf-8").digest("hex"));
    expect(getArtifact("t1", "a.md")?.content).toBe(content);
  });

  it("measures size in bytes, not characters", () => {
    // A naive `content.length` would under-report anything non-ASCII and make
    // the client's integrity check fail on an article containing an em dash.
    const content = "— Ω 🧠";
    const meta = inRun("t1", () => recordArtifact({ name: "a.md", content }));

    expect(meta?.size).toBe(Buffer.byteLength(content, "utf-8"));
    expect(meta?.size).toBeGreaterThan(content.length);
  });

  it("omits destination unless one was given", () => {
    const plain = inRun("t1", () => recordArtifact({ name: "a.md", content: "x" }));
    const aimed = inRun("t1", () => recordArtifact({ name: "b.md", content: "x", destination: "~/docs" }));

    expect(plain).not.toHaveProperty("destination");
    expect(aimed?.destination).toBe("~/docs");
  });

  it("is a no-op outside a run context, and does not throw", () => {
    expect(() => recordArtifact({ name: "a.md", content: "x" })).not.toThrow();
    expect(recordArtifact({ name: "a.md", content: "x" })).toBeUndefined();
    expect(listArtifacts("t1")).toEqual([]);
  });

  it("announces the artifact on the thread's channel without its bytes", () => {
    const seen: any[] = [];
    artifactEvents.on("artifact:t1", (e) => seen.push(e));

    inRun("t1", () => recordArtifact({ name: "a.md", content: "x" }), "run_9");

    expect(seen).toHaveLength(1);
    expect(seen[0].runId).toBe("run_9");
    expect(seen[0].artifact.name).toBe("a.md");
    expect(seen[0].artifact).not.toHaveProperty("content");

    artifactEvents.removeAllListeners("artifact:t1");
  });

  it("replaces an artifact rewritten under the same name", () => {
    inRun("t1", () => recordArtifact({ name: "a.md", content: "first" }));
    inRun("t1", () => recordArtifact({ name: "a.md", content: "second" }));

    expect(listArtifacts("t1")).toHaveLength(1);
    expect(getArtifact("t1", "a.md")?.content).toBe("second");
  });
});

describe("Thread isolation", () => {
  beforeEach(() => __resetArtifacts());
  afterEach(() => __resetArtifacts());

  it("never lets one thread read another's artifacts", () => {
    inRun("mine", () => recordArtifact({ name: "secret.md", content: "mine" }));

    // The REST layer looks artifacts up by the thread in the URL, so this is
    // the boundary that stops one caller fetching another caller's article.
    expect(getArtifact("yours", "secret.md")).toBeUndefined();
    expect(listArtifacts("yours")).toEqual([]);
    expect(listArtifacts("mine").map((a) => a.name)).toEqual(["secret.md"]);
  });

  it("keeps concurrent runs' artifacts apart", async () => {
    await Promise.all([
      inRun("a", async () => {
        await new Promise((r) => setTimeout(r, 5));
        recordArtifact({ name: "a.md", content: "from a" });
      }),
      inRun("b", async () => {
        recordArtifact({ name: "b.md", content: "from b" });
      }),
    ]);

    expect(listArtifacts("a").map((x) => x.name)).toEqual(["a.md"]);
    expect(listArtifacts("b").map((x) => x.name)).toEqual(["b.md"]);
  });
});

describe("Bounds", () => {
  beforeEach(() => __resetArtifacts());
  afterEach(() => __resetArtifacts());

  it("keeps the newest 20 artifacts per thread", () => {
    for (let i = 0; i < 25; i++) {
      inRun("t1", () => recordArtifact({ name: `a${i}.md`, content: "x" }));
    }

    const names = listArtifacts("t1").map((a) => a.name);
    expect(names).toHaveLength(20);
    expect(names).toContain("a24.md");
    expect(names).not.toContain("a4.md");
  });

  it("evicts by total bytes as well as by count", () => {
    const big = "x".repeat(2 * 1024 * 1024);
    inRun("t1", () => recordArtifact({ name: "one.md", content: big }));
    inRun("t1", () => recordArtifact({ name: "two.md", content: big }));
    inRun("t1", () => recordArtifact({ name: "three.md", content: big }));

    // 6 MB over a 5 MB ceiling: the oldest goes, the newest two stay.
    expect(listArtifacts("t1").map((a) => a.name)).toEqual(["two.md", "three.md"]);
  });

  it("keeps an oversized artifact rather than evicting it to nothing", () => {
    // A single article larger than the whole budget is still the one thing the
    // caller asked for; dropping it would fail the delivery it was recorded for.
    inRun("t1", () => recordArtifact({ name: "huge.md", content: "x".repeat(6 * 1024 * 1024) }));

    expect(listArtifacts("t1").map((a) => a.name)).toEqual(["huge.md"]);
  });

  it("moves a rewritten artifact to the back of the eviction order", () => {
    inRun("t1", () => recordArtifact({ name: "old.md", content: "x" }));
    for (let i = 0; i < 19; i++) {
      inRun("t1", () => recordArtifact({ name: `f${i}.md`, content: "x" }));
    }
    // At the ceiling now; rewriting the oldest should spare it and cost the next.
    inRun("t1", () => recordArtifact({ name: "old.md", content: "revised" }));
    inRun("t1", () => recordArtifact({ name: "new.md", content: "x" }));

    const names = listArtifacts("t1").map((a) => a.name);
    expect(names).toContain("old.md");
    expect(names).toContain("new.md");
    expect(names).not.toContain("f0.md");
  });
});
