import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { commandCodeUsage } from "./usage.js";

const period = "2026-12-01T00:00:00.000Z";
const reset = "2027-01-01T00:00:00.000Z";
let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-command-code-usage-"));
  await mkdir(path.join(home, ".commandcode"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function save(name: string, value: unknown) {
  return writeFile(path.join(home, ".commandcode", name), JSON.stringify(value));
}
function launch(env: Record<string, string> = {}) {
  return { command: "command-code", args: ["acp"], env: { HOME: home, ...env } };
}

function billing(
  options: {
    org?: boolean;
    reject?: boolean;
    missingSummary?: boolean;
    periodStart?: string;
    limited?: boolean;
  } = {},
) {
  const urls: URL[] = [];
  const fetchApi: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    urls.push(url);
    expect(url.origin).toBe("https://api.commandcode.ai");
    const key = new Headers(init?.headers).get("Authorization");
    expect(key).toMatch(/^Bearer fixture-/);
    if (options.reject) return new Response(null, { status: 401 });
    switch (url.pathname) {
      case "/v1/whoami":
        return Response.json({
          user: { id: key === "Bearer fixture-other" ? "other" : "user" },
          org: options.org ? { id: "team", login: "Acme" } : null,
          orgLimits: options.org
            ? [
                {
                  scope: "model",
                  model: "flash",
                  limit: 50,
                  spent: 5,
                  resetInterval: "monthly",
                  resetAt: reset,
                },
              ]
            : [],
        });
      case "/v1/billing/credits":
        return Response.json({
          credits: { monthlyCredits: 7, purchasedCredits: 0, freeCredits: 3 },
          windowLimits: {
            limited: options.limited ?? true,
            fiveHour: { cap: 10, used: 2, resetAt: Date.parse(reset) },
            weekly: { cap: 30, used: 0, resetAt: null },
          },
          sandboxAccess: true,
          sandboxMinutes: { usedMinutes: 2, limitMinutes: 100 },
        });
      case "/v1/billing/subscriptions":
        return Response.json({
          data: { planId: "individual-goat", currentPeriodStart: period, currentPeriodEnd: reset },
        });
      case "/v1/usage/summary":
        return options.missingSummary
          ? new Response(null, { status: 503 })
          : Response.json({
              totalMonthlyCredits: 3,
              totalCount: 6,
              totalCost: 4.5,
              periodStart: options.periodStart ?? period,
              periodBasis: "billing-period",
            });
      default:
        throw new Error("Unexpected billing request");
    }
  };
  return { source: commandCodeUsage(fetchApi), urls };
}

test("reports the billed organization's limits and separates credits from model cost", async () => {
  const { source, urls } = billing({ org: true });
  await save("auth.json", { apiKey: "fixture-file" });
  const [acct] = await source.discover({ kind: "global", launch: launch() });
  const [agent] = await source.discover({
    kind: "session",
    provider: "command-code",
    env: {},
    launch: launch(),
  });
  expect(agent).toEqual(acct);
  expect(acct.label).toBe("Acme");
  expect(JSON.stringify(acct)).not.toContain("fixture-file");
  const report = await source.fetch(acct.input);
  expect(report).toMatchObject({
    status: "available",
    planLabel: "GOAT",
    windows: [
      { id: "five_hour", usedPct: 20, remainingPct: 80, resetsAt: reset, durationSeconds: 18000 },
      { id: "weekly", usedPct: 0, remainingPct: 100, resetsAt: null, durationSeconds: 604800 },
    ],
    balances: expect.arrayContaining([
      expect.objectContaining({
        id: "monthly_credits",
        remaining: 7,
        used: 3,
        limit: 10,
        unit: "credits",
        resetsAt: reset,
      }),
      expect.objectContaining({ id: "purchased_credits", remaining: 0 }),
      expect.objectContaining({ id: "org:model:flash:monthly", unit: "usd", used: 5, limit: 50 }),
      expect.objectContaining({ id: "cost", used: 4.5, unit: "usd" }),
    ]),
    details: expect.arrayContaining([
      expect.objectContaining({ id: "cloud_minutes", value: "2 / 100" }),
      expect.objectContaining({ id: "requests", value: "6" }),
    ]),
  });
  expect(
    urls
      .filter((url) => url.pathname !== "/v1/whoami")
      .every((url) => url.searchParams.get("orgId") === "team"),
  ).toBe(true);
  expect(urls.find((url) => url.pathname === "/v1/usage/summary")?.searchParams.get("since")).toBe(
    period,
  );
});

test("environment login wins, a rotated file key keeps the account, and old inputs cannot read a new login", async () => {
  const { source } = billing();
  await save("auth.json", { apiKey: "fixture-file" });
  const [file] = await source.discover({ kind: "global", launch: launch() });
  const [env] = await source.discover({
    kind: "session",
    provider: "command-code",
    env: { COMMAND_CODE_API_KEY: "fixture-other" },
    launch: launch(),
  });
  expect(env.key).not.toBe(file.key);
  expect(JSON.stringify(env)).not.toContain("fixture-other");
  await save("auth.json", { apiKey: "fixture-rotated" });
  const [rotated] = await source.discover({ kind: "global", launch: launch() });
  expect(rotated.key).toBe(file.key);
  await expect(source.fetch(file.input)).rejects.toThrow("login changed");
});

test("local-only settings, missing logins, other providers and custom backends do not contact billing", async () => {
  const { source, urls } = billing();
  expect(await source.discover({ kind: "global", launch: launch() })).toEqual([]);
  await save("auth.json", { apiKey: "fixture-file" });
  expect(
    await source.discover({ kind: "session", provider: "codex", env: {}, launch: launch() }),
  ).toEqual([]);
  for (const env of [
    { CMD_LOCAL_ONLY: "1" },
    { COMMANDCODE_SANDBOX: "true", COMMANDCODE_API_URL: "https://example.com" },
  ]) {
    expect(await source.discover({ kind: "global", launch: launch(env) })).toEqual([]);
  }
  await save("config.json", { localOnly: true });
  expect(await source.discover({ kind: "global", launch: launch() })).toEqual([]);
  expect(urls).toHaveLength(0);
});

test("an account without rolling limits only shows its balances", async () => {
  const { source } = billing({ limited: false });
  await save("auth.json", { apiKey: "fixture-file" });
  const [account] = await source.discover({ kind: "global", launch: launch() });
  expect(await source.fetch(account.input)).toMatchObject({
    status: "available",
    windows: [],
    balances: expect.arrayContaining([expect.objectContaining({ id: "monthly_credits" })]),
  });
});

test("a refused sign-in stays visible with a remedy", async () => {
  const { source } = billing({ reject: true });
  const [acct] = await source.discover({
    kind: "global",
    launch: launch({ COMMAND_CODE_API_KEY: "fixture-invalid" }),
  });
  expect(await source.fetch(acct.input)).toEqual({
    status: "unavailable",
    problem: { kind: "rejected", status: 401, refreshedBy: "command-code" },
  });
});

test.each([{ missingSummary: true }, { periodStart: "2026-11-01T00:00:00.000Z" }])(
  "keeps live quota and does not combine unrelated spend with monthly credits",
  async (options) => {
    const { source } = billing(options);
    await save("auth.json", { apiKey: "fixture-file" });
    const [acct] = await source.discover({ kind: "global", launch: launch() });
    const report = await source.fetch(acct.input);
    expect(report).toMatchObject({
      status: "available",
      windows: expect.arrayContaining([expect.objectContaining({ id: "five_hour", usedPct: 20 })]),
      balances: expect.arrayContaining([
        expect.objectContaining({ id: "monthly_credits", remaining: 7, limit: null }),
      ]),
    });
    if (options.missingSummary && report.status === "available")
      expect(report.balances?.some((b) => b.id === "cost")).toBe(false);
  },
);
