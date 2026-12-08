import { z } from "zod";
import {
  toneFromUsedPct,
  unavailable,
  usedPctOf,
  windowFromUsedPct,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

const amount = z.number().nonnegative();
const date = z.iso.datetime({ offset: true });
const quota = z.object({ used: amount, cap: amount, resetAt: z.number().nullish() });
const identity = z.object({ id: z.string().min(1) });
const whoami = z.object({
  user: identity.extend({ userName: z.string().nullish() }),
  org: identity.extend({ login: z.string().nullish() }).nullish(),
  orgLimits: z
    .array(
      z.object({
        scope: z.string(),
        model: z.string().nullish(),
        modelLabel: z.string().nullish(),
        resetInterval: z.string(),
        spent: amount,
        limit: amount,
        resetAt: date.nullish(),
      }),
    )
    .nullish(),
});
export type BillingIdentity = z.infer<typeof whoami>;
const creditsResponse = z.object({
  credits: z
    .object({
      monthlyCredits: amount.nullish(),
      purchasedCredits: amount.nullish(),
      freeCredits: amount.nullish(),
    })
    .nullable(),
  windowLimits: z
    .object({ limited: z.boolean(), fiveHour: quota.nullish(), weekly: quota.nullish() })
    .nullish(),
  sandboxAccess: z.boolean().optional(),
  sandboxMinutes: z
    .object({ usedMinutes: amount, limitMinutes: amount, resetAt: z.number().nullish() })
    .nullish(),
});
const subscriptionResponse = z.object({
  data: z
    .object({
      planId: z.string().nullish(),
      currentPeriodStart: date.nullish(),
      currentPeriodEnd: date.nullish(),
    })
    .nullable(),
});
const summaryResponse = z.object({
  totalCost: amount,
  totalCount: amount,
  totalMonthlyCredits: amount.nullish(),
  periodBasis: z.string().nullish(),
  periodStart: date.nullish(),
});

export class BillingHttpError extends Error {
  constructor(readonly status: number) {
    super(`Command Code billing API returned HTTP ${status}`);
  }
}

export function billingClient(origin: string, apiKey: string, fetchApi: typeof fetch) {
  const get = async (path: string, query: Record<string, string> = {}) => {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(query).toString();
    const response = await fetchApi(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new BillingHttpError(response.status);
    return response.json();
  };
  return {
    async identity() {
      return whoami.parse(await get("/v1/whoami", { limits: "1" }));
    },
    async report(account: BillingIdentity): Promise<UsageReport> {
      const query: Record<string, string> = account.org ? { orgId: account.org.id } : {};
      const details: UsageDetail[] = [];
      // The credits endpoint owns the live limits. A missing subscription or spend
      // summary must not hide those limits or turn a missing figure into a zero.
      function optionalData<T>(request: Promise<T>, id: string, label: string): Promise<T | null> {
        return request.catch(() => {
          details.push({ id, label, value: "Unavailable" });
          return null;
        });
      }
      const [creditData, subscription] = await Promise.all([
        get("/v1/billing/credits", query).then((value) => creditsResponse.parse(value)),
        optionalData(
          get("/v1/billing/subscriptions", query).then(
            (value) => subscriptionResponse.parse(value).data,
          ),
          "subscription",
          "Subscription",
        ),
      ]);
      const since = subscription?.currentPeriodStart;
      const summary = await optionalData(
        get("/v1/usage/summary", since ? { ...query, since } : query).then((value) =>
          summaryResponse.parse(value),
        ),
        "usage_summary",
        "Usage summary",
      );
      const windows = quotaWindows(creditData.windowLimits);
      const balances = creditBalances(creditData.credits, subscription, summary);
      balances.push(...orgBalances(account));
      const sandbox = cloudMinutes(creditData);
      if (sandbox) details.push(sandbox);
      if (
        !creditData.credits &&
        !subscription &&
        !windows.length &&
        !balances.length &&
        !details.length &&
        !summary?.totalCount
      )
        return unavailable({
          kind: "no_quota",
          detail: "Command Code reported no account usage or credits.",
        });
      if (summary) {
        const period = summary.periodBasis === "billing-period" ? " this billing period" : "";
        details.push({
          id: "requests",
          label: `Requests${period}`,
          value: String(summary.totalCount),
        });
        balances.push({
          id: "cost",
          label: `Model usage cost${period}`,
          unit: "usd",
          used: summary.totalCost,
        });
      }
      return {
        status: "available",
        planLabel: displayPlan(subscription?.planId),
        windows,
        balances,
        details,
      };
    },
  };
}

type Credits = z.infer<typeof creditsResponse>;
type Subscription = z.infer<typeof subscriptionResponse>["data"];
type Summary = z.infer<typeof summaryResponse>;

function quotaWindows(limits: Credits["windowLimits"]): UsageWindow[] {
  const windows: UsageWindow[] = [];
  if (!limits?.limited) return windows;
  for (const [key, label, shortLabel, durationSeconds] of [
    ["fiveHour", "5-hour limit", "5h", 18_000],
    ["weekly", "Weekly", "wk", 604_800],
  ] as const) {
    const window = limits[key];
    if (!window || window.cap <= 0) continue;
    const pct = Math.min(100, (window.used / window.cap) * 100);
    windows.push(
      windowFromUsedPct({
        id: key === "fiveHour" ? "five_hour" : key,
        label,
        shortLabel,
        utilizationPct: pct,
        resetsAt: resetTime(window.resetAt),
        durationSeconds,
        summary: true,
        tone: toneFromUsedPct(pct),
      }),
    );
  }
  return windows;
}

function creditBalances(
  credit: Credits["credits"],
  subscription: Subscription,
  summary: Summary | null,
): UsageBalance[] {
  const balances: UsageBalance[] = [];
  const since = subscription?.currentPeriodStart;
  if (credit?.monthlyCredits != null) {
    // Only combine spend and balance when both describe this billing period.
    const samePeriod =
      since && summary?.periodStart && Date.parse(since) === Date.parse(summary.periodStart);
    const used = samePeriod ? summary.totalMonthlyCredits : null;
    balances.push({
      id: "monthly_credits",
      label: "Monthly credits",
      unit: "credits",
      remaining: credit.monthlyCredits,
      used,
      limit: used != null ? used + credit.monthlyCredits : null,
      resetsAt: subscription?.currentPeriodEnd,
    });
  }
  if (credit?.purchasedCredits != null)
    balances.push({
      id: "purchased_credits",
      label: "Purchased credits",
      unit: "credits",
      remaining: credit.purchasedCredits,
    });
  if (credit?.freeCredits != null)
    balances.push({
      id: "free_credits",
      label: "Free credits",
      unit: "credits",
      remaining: credit.freeCredits,
    });
  return balances;
}

function cloudMinutes(data: Credits): UsageDetail | undefined {
  const sandbox = data.sandboxMinutes;
  if (data.sandboxAccess && sandbox && (sandbox.limitMinutes > 0 || sandbox.usedMinutes > 0)) {
    return {
      id: "cloud_minutes",
      label: "Cloud minutes",
      value:
        sandbox.limitMinutes > 0
          ? `${sandbox.usedMinutes} / ${sandbox.limitMinutes}`
          : String(sandbox.usedMinutes),
    };
  }
}

function orgBalances(account: BillingIdentity): UsageBalance[] {
  const balances: UsageBalance[] = [];
  for (const cap of account.orgLimits ?? []) {
    const name = cap.scope === "model" ? (cap.modelLabel ?? cap.model ?? "Model") : "Organization";
    balances.push({
      id: `org:${cap.scope}:${cap.model ?? ""}:${cap.resetInterval}`,
      label: `${name} spend limit (${cap.resetInterval})`,
      unit: "usd",
      used: cap.spent,
      limit: cap.limit,
      remaining: Math.max(0, cap.limit - cap.spent),
      resetsAt: cap.resetAt,
      tone: toneFromUsedPct(cap.limit === 0 ? 100 : usedPctOf(cap.spent, cap.limit)),
    });
  }
  return balances;
}

function displayPlan(id: string | null | undefined): string | undefined {
  if (!id) return undefined;
  const plan = id
    .replaceAll("_", "-")
    .match(/^(individual|teams)-(goat|go|pro|max|ultra|provider)(?:-|$)/);
  if (!plan) return id;
  const name = plan[2] === "goat" ? "GOAT" : plan[2]![0]!.toUpperCase() + plan[2]!.slice(1);
  return plan[1] === "teams" ? `Teams ${name}` : name;
}

function resetTime(ms: number | null | undefined): string | null {
  if (ms == null || ms <= 0 || !Number.isFinite(new Date(ms).getTime())) return null;
  return new Date(ms).toISOString();
}
