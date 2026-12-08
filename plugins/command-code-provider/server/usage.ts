import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  hashAccountKey,
  unavailable,
  type UsageScope,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { BillingHttpError, billingClient, type BillingIdentity } from "./billing.js";

const input = z.object({ login: z.string() }).strict();
const authFile = z.object({ apiKey: z.string().trim().min(1) });
const configFile = z.object({ localOnly: z.boolean().optional() });

async function readJson(file: string): Promise<unknown> {
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return JSON.parse(content);
  } catch {
    throw new Error(`Invalid JSON in Command Code's ${path.basename(file)}.`);
  }
}

interface Login {
  origin: string;
  config: string;
  auth: string;
  envKey?: string;
}

function loginForScope(scope: UsageScope): Login | null {
  if (scope.kind === "session" && scope.provider !== "command-code") return null;
  const launch = scope.launch;
  if (!launch) return null;
  const env = scope.kind === "session" ? { ...launch.env, ...scope.env } : launch.env;
  const home = env.HOME || env.USERPROFILE;
  if (
    !home ||
    env.CMD_LOCAL_ONLY === "1" ||
    env.CMD_LOCAL_ONLY === "true" ||
    launch.args.includes("--local-only")
  )
    return null;
  // Local development and sandbox API overrides can bill a different deployment.
  if (
    env.COMMANDCODE_API_ENV === "local" ||
    launch.args.includes("--local") ||
    (env.COMMANDCODE_SANDBOX === "true" && env.COMMANDCODE_API_URL)
  )
    return null;
  const staging = env.COMMANDCODE_API_ENV === "staging" || launch.args.includes("--staging");
  const dir = path.join(home, ".commandcode");
  return {
    origin: staging ? "https://staging-api.commandcode.ai" : "https://api.commandcode.ai",
    config: path.join(dir, staging ? "config.staging.json" : "config.json"),
    auth: path.join(dir, staging ? "auth.staging.json" : "auth.json"),
    envKey: env.COMMAND_CODE_API_KEY?.trim() || undefined,
  };
}

async function readKey(login: Login) {
  if (configFile.parse(await readJson(login.config)).localOnly) return null;
  if (login.envKey) return { apiKey: login.envKey };
  return authFile.safeParse(await readJson(login.auth)).data ?? null;
}

function locator(login: Login, key: string) {
  return hashAccountKey(JSON.stringify([login.origin, login.auth, Boolean(login.envKey), key]));
}

function accountKey(origin: string, account: BillingIdentity) {
  return hashAccountKey(
    JSON.stringify([origin, account.org ? "org" : "user", account.org?.id ?? account.user.id]),
  );
}

export function commandCodeUsage(fetchApi: typeof fetch = fetch): UsageSourceRegistration {
  // File keys are re-read on fetch. Launch-only keys have no file and stay in this plugin process.
  const logins = new Map<
    string,
    { login: Login; account?: string; label?: string; retryAfter?: number }
  >();
  return {
    id: "command-code",
    label: "Command Code",
    icon: "icon.svg",
    provider: "command-code",
    input,
    async discover(scope) {
      const login = loginForScope(scope);
      if (!login) return [];
      const credentials = await readKey(login);
      if (!credentials) return [];
      const id = locator(login, credentials.apiKey);
      const entry = logins.get(id) ?? { login };
      if (!entry.account && (!entry.retryAfter || Date.now() >= entry.retryAfter)) {
        try {
          // A login can bill an organization even when auth.json names an individual.
          const account = await billingClient(
            login.origin,
            credentials.apiKey,
            fetchApi,
          ).identity();
          entry.account = accountKey(login.origin, account);
          entry.label = (account.org ? account.org.login : account.user.userName) ?? undefined;
        } catch {
          // Keep the card so fetch can show the sign-in or service error.
          entry.retryAfter = Date.now() + 30_000;
        }
      }
      logins.delete(id);
      if (logins.size >= 128) logins.delete(logins.keys().next().value!);
      logins.set(id, entry);
      return [
        {
          key:
            entry.account ??
            hashAccountKey(JSON.stringify([login.auth, login.envKey ? id : "file"])),
          label: entry.label,
          harness: "Command Code",
          input: { login: id },
        },
      ];
    },
    async fetch(value) {
      const { login: id } = input.parse(value);
      const entry = logins.get(id);
      const credentials = entry && (await readKey(entry.login));
      if (!entry || !credentials || locator(entry.login, credentials.apiKey) !== id)
        throw new Error("Command Code login changed. Refresh Usage.");
      const api = billingClient(entry.login.origin, credentials.apiKey, fetchApi);
      try {
        const account = await api.identity();
        if (entry.account && accountKey(entry.login.origin, account) !== entry.account) {
          logins.delete(id);
          throw new Error("Command Code billing account changed. Refresh Usage.");
        }
        return await api.report(account);
      } catch (error) {
        if (error instanceof BillingHttpError && (error.status === 401 || error.status === 403)) {
          return unavailable({
            kind: "rejected",
            status: error.status,
            refreshedBy: "command-code",
          });
        }
        throw error;
      }
    },
  };
}
