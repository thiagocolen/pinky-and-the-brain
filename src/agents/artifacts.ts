import { AsyncLocalStorage } from "async_hooks";
import { EventEmitter } from "events";
import { createHash } from "crypto";
import { logger } from "../utils/logger.js";

/**
 * Delivery of agent-written files to the machine that asked for them.
 *
 * The tools in `tools.ts` write with `fs`, to paths under `process.cwd()`. Run
 * through `npm run cli` that cwd is the user's own checkout and the file
 * genuinely appears. Run through the hosted service it is `/app` inside the
 * container, so the write succeeds, returns a real absolute path, and lands on
 * a filesystem the caller cannot reach — the failure that made an article
 * "saved" to `/` vanish.
 *
 * The server-side write stays: `read_article`, `update_article` and
 * `publish_article` all round-trip through that directory within a run, and
 * that works. What was missing is a way for the bytes to leave the service. So
 * every write also records an *artifact* here, the REST layer announces it on
 * the run's SSE stream and serves it over HTTP, and the client writes it to
 * real local disk.
 */

/** Identifies the run a tool call belongs to, for tools that cannot be passed one. */
export interface RunContext {
  threadId: string;
  runId?: string;
}

export interface ArtifactMeta {
  /** Bare filename, already sanitised by `resolveArticlePath`. */
  name: string;
  size: number;
  sha256: string;
  createdAt: string;
  /**
   * Folder the caller named, to be resolved on *their* filesystem. Set only by
   * `export_article`; absent means "wherever the client keeps artifacts".
   */
  destination?: string;
}

export interface Artifact extends ArtifactMeta {
  content: string;
}

/**
 * Where a tool's `fs` write actually lands.
 *
 * Set by the entry point rather than sniffed from the environment: `server.ts`
 * declares `"remote"`, while `cli.ts`, `mcp.ts` and the ACP server leave the
 * default. Nothing here tries to guess whether it is running in a container.
 */
export type DeliveryMode = "local" | "remote";

let mode: DeliveryMode = "local";

export function setDeliveryMode(next: DeliveryMode): void {
  mode = next;
  logger.info(`[Artifacts] Delivery mode: ${next}`);
}

export function deliveryMode(): DeliveryMode {
  return mode;
}

/**
 * The run a tool call belongs to.
 *
 * The tools are module-level singletons invoked by `deepagents`, several frames
 * below anything that knows the thread id, and their signatures are fixed by
 * their schemas. An async scope carries the context down without a parameter
 * needing to survive that journey, and stays correct when runs overlap.
 */
export const runContext = new AsyncLocalStorage<RunContext>();

/** Emits `artifact:<threadId>` with `{ artifact: ArtifactMeta, runId?: string }`. */
export const artifactEvents = new EventEmitter();

interface ThreadArtifacts {
  artifacts: Map<string, Artifact>;
  lastTouched: number;
}

const store = new Map<string, ThreadArtifacts>();

/**
 * Bounds. The registry is in memory and fed by filenames a model chooses, so it
 * is a slow leak on a 512 MB container without them. Delivery happens within
 * the run that produced the artifact, so holding more than a session's worth
 * buys nothing.
 */
const MAX_ARTIFACTS_PER_THREAD = 20;
const MAX_BYTES_PER_THREAD = 5 * 1024 * 1024;
const THREAD_TTL_MS = 2 * 60 * 60 * 1000;

function sweepIdleThreads(now: number): void {
  for (const [threadId, entry] of store) {
    if (now - entry.lastTouched > THREAD_TTL_MS) store.delete(threadId);
  }
}

/** Drops the oldest artifacts until the thread is within both bounds. */
function evictToBounds(entry: ThreadArtifacts): void {
  const overBytes = () => {
    let total = 0;
    for (const artifact of entry.artifacts.values()) total += artifact.size;
    return total > MAX_BYTES_PER_THREAD;
  };

  // Map iteration is insertion-ordered, and re-recording a name deletes before
  // it re-inserts, so the first key is always the least recently written.
  while (entry.artifacts.size > MAX_ARTIFACTS_PER_THREAD || (entry.artifacts.size > 1 && overBytes())) {
    const oldest = entry.artifacts.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    entry.artifacts.delete(oldest);
  }
}

/**
 * Records a file the agent wrote, and announces it to whoever is streaming the run.
 *
 * Never throws: this is called from inside tools, where a delivery problem must
 * not become a failed article. Outside a run context — a unit test calling a
 * tool directly, or the MCP server — there is no stream to announce to and
 * nothing to key the artifact by, so it is skipped.
 */
export function recordArtifact(input: { name: string; content: string; destination?: string }): ArtifactMeta | undefined {
  const context = runContext.getStore();
  if (!context) {
    logger.debug(`[Artifacts] No run context; not recording "${input.name}".`);
    return undefined;
  }

  const now = Date.now();
  sweepIdleThreads(now);

  const artifact: Artifact = {
    name: input.name,
    content: input.content,
    size: Buffer.byteLength(input.content, "utf-8"),
    sha256: createHash("sha256").update(input.content, "utf-8").digest("hex"),
    createdAt: new Date(now).toISOString(),
    ...(input.destination ? { destination: input.destination } : {}),
  };

  let entry = store.get(context.threadId);
  if (!entry) {
    entry = { artifacts: new Map(), lastTouched: now };
    store.set(context.threadId, entry);
  }
  entry.lastTouched = now;

  // Delete before setting so a rewritten file moves to the back of the
  // insertion order and is not the next one evicted.
  entry.artifacts.delete(artifact.name);
  entry.artifacts.set(artifact.name, artifact);
  evictToBounds(entry);

  const { content: _content, ...meta } = artifact;
  logger.info(`[Artifacts] Recorded ${meta.name} (${meta.size} bytes) for thread ${context.threadId}`);
  artifactEvents.emit(`artifact:${context.threadId}`, { artifact: meta, runId: context.runId });
  return meta;
}

/** Metadata for everything recorded on a thread, oldest first. Never the bytes. */
export function listArtifacts(threadId: string): ArtifactMeta[] {
  const entry = store.get(threadId);
  if (!entry) return [];
  return [...entry.artifacts.values()].map(({ content: _content, ...meta }) => meta);
}

/** One artifact, bytes included, or undefined if this thread never wrote it. */
export function getArtifact(threadId: string, name: string): Artifact | undefined {
  return store.get(threadId)?.artifacts.get(name);
}

/** Test seam: empties the registry and restores the default delivery mode. */
export function __resetArtifacts(): void {
  store.clear();
  mode = "local";
}
