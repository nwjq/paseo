import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { commandCodeUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider({
    ...runAcpProvider({
      id: "command-code",
      label: "Command Code",
      description: "Command Code CLI on your host",
      icon: "icon.svg",
      command: ["command-code", "acp"],
      acpOptions: { perModelThinkingOptions: true, waitForInitialCommands: true },
    }),
    docsUrl: "https://commandcode.ai/docs/acp",
    installation: { installUrl: "https://commandcode.ai/docs" },
  });
  server.registerUsageSource(commandCodeUsage());
  return () => {};
}
