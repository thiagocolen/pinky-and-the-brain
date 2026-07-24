import { describe, it, expect, vi, afterAll, beforeEach } from "vitest";
import { AIMessage, BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";

/**
 * The load-bearing assumption behind artifact delivery, tested against the real
 * agent rather than asserted.
 *
 * `recordArtifact` learns which thread a file belongs to from an async context
 * established by the caller, several frames above `deepagents`' tool executor.
 * Nothing in the tool's signature carries it. If that context did not survive
 * the journey — a queue established outside the scope, a worker boundary — every
 * artifact would be silently dropped and articles would go on vanishing, with
 * the unit tests still green. So the run below is driven through a real
 * `save_article` tool call by a scripted model, and the artifact is looked up
 * afterwards by thread id.
 */

class ScriptedChatModel extends BaseChatModel {
  script: AIMessage[];

  constructor(script: AIMessage[]) {
    super({});
    this.script = script;
  }

  _llmType(): string {
    return "scripted-test-model";
  }

  bindTools(): this {
    return this;
  }

  async _generate(): Promise<ChatResult> {
    const message = this.script.shift() ?? new AIMessage("Script exhausted, Pinky.");
    return { generations: [{ text: String(message.content ?? ""), message }], llmOutput: {} };
  }
}

const scripted = vi.hoisted(() => ({ model: undefined as any }));

class DelegatingChatModel extends BaseChatModel {
  _llmType(): string {
    return "delegating-test-model";
  }

  bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    return scripted.model._generate(messages);
  }
}

vi.mock("../../utils/model.js", () => ({
  createChatModel: () => new DelegatingChatModel({}),
}));

vi.mock("../../config.js", () => ({
  config: {
    anthropicApiKey: "mock-key-for-testing",
    anthropicModel: "claude-sonnet-5",
    patbaApiKey: "mock-key-for-testing",
  },
  projectRoot: process.cwd(),
}));

import { runGraphWorkflow, checkpointer } from "../../agents/graph.js";
import {
  __resetArtifacts,
  artifactEvents,
  getArtifact,
  listArtifacts,
  runContext,
  setDeliveryMode,
} from "../../agents/artifacts.js";

const ARTICLE = "# Cellular Automata\n\nA grid of cells, Pinky, and a rule.\n";

describe("Artifact capture through a real agent run", () => {
  const suffix = Math.random().toString(36).substring(7);

  beforeEach(() => {
    __resetArtifacts();
  });

  afterAll(async () => {
    __resetArtifacts();
    await checkpointer.close();
  });

  it("records what save_article wrote, keyed by the thread of the enclosing run", async () => {
    const threadId = `test-artifact-${suffix}`;
    scripted.model = new ScriptedChatModel([
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "call_1",
            name: "save_article",
            args: { filename: "automata.md", content: ARTICLE },
          },
        ],
      }),
      new AIMessage("Saved, Pinky."),
    ]);

    const seen: any[] = [];
    artifactEvents.on(`artifact:${threadId}`, (event) => seen.push(event));

    await runContext.run({ threadId, runId: "run_test" }, () =>
      runGraphWorkflow("the-brain", "save it", threadId, () => {}),
    );

    const listed = listArtifacts(threadId);
    expect(listed.map((a) => a.name)).toEqual(["automata.md"]);
    expect(getArtifact(threadId, "automata.md")?.content).toBe(ARTICLE);

    // Announced live, tagged with the run, and carrying no bytes.
    expect(seen).toHaveLength(1);
    expect(seen[0].runId).toBe("run_test");
    expect(seen[0].artifact.name).toBe("automata.md");
    expect(seen[0].artifact).not.toHaveProperty("content");

    artifactEvents.removeAllListeners(`artifact:${threadId}`);
  });

  it("records nothing when no run context encloses the call", async () => {
    const threadId = `test-no-context-${suffix}`;
    scripted.model = new ScriptedChatModel([
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "call_1",
            name: "save_article",
            args: { filename: "orphan.md", content: ARTICLE },
          },
        ],
      }),
      new AIMessage("Saved, Pinky."),
    ]);

    // The local CLI and the MCP server run exactly like this. The write is real
    // and local; there is simply no stream to deliver anything to.
    const result = await runGraphWorkflow("the-brain", "save it", threadId, () => {});

    expect(listArtifacts(threadId)).toEqual([]);
    expect(result.instructorState?.explanation).toContain("Pinky");
  });

  it("carries export_article's folder as a destination instead of writing it server-side", async () => {
    setDeliveryMode("remote");
    const threadId = `test-destination-${suffix}`;

    scripted.model = new ScriptedChatModel([
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "call_1",
            name: "save_article",
            args: { filename: "destined.md", content: ARTICLE },
          },
        ],
      }),
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id: "call_2",
            name: "export_article",
            args: { filename: "destined.md", folder: "D:/_code-projects/out" },
          },
        ],
      }),
      new AIMessage("Delivered, Pinky."),
    ]);

    await runContext.run({ threadId }, () =>
      runGraphWorkflow("the-brain", "save it to D:/_code-projects/out", threadId, () => {}),
    );

    const artifact = getArtifact(threadId, "destined.md");
    expect(artifact?.destination).toBe("D:/_code-projects/out");
    expect(artifact?.content).toBe(ARTICLE);
  });
});
