import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { BuiltinPluginLoader } from "../plugins/builtin/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("Command Code reads a workspace file and recalls it after reopening the session", async () => {
  const provider = "command-code";
  const model = "deepseek/deepseek-v4.1-flash";
  const daemon = await createTestPaseoDaemon({
    agentClients: {},
    builtinPlugins: new BuiltinPluginLoader(undefined, ["command-code-provider"]),
    mcpEnabled: false,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.19.3",
  });
  const cwd = path.join(daemon.paseoHome, "workspace");
  const note = path.join(cwd, "note.txt");
  const token = randomUUID();
  try {
    await mkdir(cwd);
    await writeFile(note, token);
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const { models, error } = await client.listProviderModels(provider, { cwd });
    expect(error).toBeNull();
    expect(models.find((entry) => entry.id === model)?.thinkingOptions).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "low" })]),
    );
    const agent = await client.createAgent({
      provider,
      cwd,
      model,
      modeId: "plan",
      thinkingOptionId: "low",
    });
    expect(agent.currentModeId).toBe("plan");
    expect(agent.model).toBe(model);
    expect(agent.thinkingOptionId).toBe("low");

    await client.sendMessage(agent.id, "Read note.txt and reply with only its contents.");
    const first = await client.waitForFinish(agent.id, 90_000);
    expect(first.error).toBeFalsy();
    expect(first.lastMessage).toContain(token);
    const timeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(
      timeline.entries.some(({ item }) => item.type === "tool_call" && item.status === "completed"),
    ).toBe(true);

    await unlink(note);
    await client.refreshAgent(agent.id);
    expect((await client.fetchAgent(agent.id))?.agent.model).toBe(model);
    await client.sendMessage(
      agent.id,
      "Repeat the contents of the note from our previous turn. Use no tools.",
    );
    const second = await client.waitForFinish(agent.id, 90_000);
    expect(second.error).toBeFalsy();
    expect(second.lastMessage).toContain(token);
  } finally {
    await client.close();
    await daemon.close();
  }
}, 240_000);
