/**
 * The judge `factory up --agents` runs through its own model proxy when no `FACTORY_JUDGE_*`
 * settings name another one.
 *
 * - The models it may use come from the run's pinned workflow, the providers the proxy has keys
 *   for and the price table (`embeddedJudgeCatalog`).
 * - Each judgement calls the proxy with a token of its run (`ModelProxy.withJudgeToken`), so the
 *   run's model grant applies to it and its spend counts toward the run's budget.
 * - What its judgements spent is read back from the run's gate results (`judgeSpend`), so a restart
 *   doesn't forget it.
 */
import { defaultHarnessModel } from "@agentrail/agent-stage";
import type { FactoryEvent } from "@agentrail/contracts";
import type { GateEvaluator } from "@agentrail/gates";
import { type CatalogEntry, createProxyJudgeModel, selectModel } from "@agentrail/judge";
import { type PriceInput, type PriceTable, priceFor } from "@agentrail/model-proxy";
import { judgeEvaluator } from "@agentrail/verify";
import { type CompiledWorkflow, modelRefusal } from "@agentrail/workflow";
import {
  type LeaseTokenSource,
  type ModelProxy,
  type RunSpend,
  spendOf,
  workflowModels,
} from "./up-model-proxy.ts";

/** The vendors `createProxyJudgeModel` can call, each with the harness whose default model it uses. */
const JUDGE_VENDORS = { anthropic: "claude-code", openai: "codex" } as const;

function entryOf(id: string, prices: PriceTable): CatalogEntry {
  const slash = id.indexOf("/");
  const price = priceFor(prices, id);
  return {
    vendor: id.slice(0, slash),
    model: id.slice(slash + 1),
    ...(price
      ? { price: { inputUsdPerMTok: price.inputPerMTok, outputUsdPerMTok: price.outputPerMTok } }
      : {}),
  };
}

/**
 * What a run's embedded judgements spent, by its recorded gate results: `RunView.usage` holds the
 * agents' spend only. A cached result spent nothing. A model without a price counts its tokens.
 */
export function judgeSpend(events: readonly FactoryEvent[], prices: PriceInput = {}): RunSpend {
  return spendOf(
    events.flatMap((e) => {
      if (e.type !== "gate.result_recorded") return [];
      const { kind, cached, metrics, judge } = e.payload;
      if (kind !== "llm_judge" || cached) return [];
      const inputTokens = metrics?.input_tokens ?? 0;
      const outputTokens = metrics?.output_tokens ?? 0;
      const price = judge && priceFor(prices, judge.model);
      const costUsd = price
        ? (inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1_000_000
        : 0;
      return [{ inputTokens, outputTokens, costUsd }];
    }),
  );
}

/**
 * The judge models of one gate, best first: the price table's exact models, then each vendor's
 * built-in default, then the model the gate itself names (`selector`), if it names one exactly.
 * Another gate's model is never among them. Vendors the workflow's agents don't use come first, for a gate that names no
 * model: the judge should be another vendor's.
 */
export function embeddedJudgeCatalog(
  proxy: Pick<ModelProxy, "providers" | "prices">,
): (workflow: CompiledWorkflow, selector?: string) => readonly CatalogEntry[] {
  const vendors = (["anthropic", "openai"] as const).filter((v) => proxy.providers.includes(v));
  const served = (id: string) => vendors.some((v) => id.startsWith(`${v}/`));
  return (workflow, selector) => {
    const agents = workflowModels(workflow, []);
    const usedByAgents = (id: string) =>
      agents.some((a) => a.split("/")[0] === id.split("/")[0]) ? 1 : 0;
    const chosen = [
      ...Object.keys(proxy.prices),
      ...vendors.flatMap((v) => defaultHarnessModel(JUDGE_VENDORS[v]) ?? []),
    ]
      // One the team policy doesn't allow is passed over; one a gate names is refused aloud, by
      // the run's model grant.
      .filter((id) => modelRefusal(workflow.policy?.allow, id, "") === undefined)
      .sort((a, b) => usedByAgents(a) - usedByAgents(b));
    const ids = [...chosen, ...(selector ? [selector] : [])].filter(
      (id) => served(id) && !id.includes("*"),
    );
    return [...new Set(ids)].map((id) => entryOf(id, proxy.prices));
  };
}

/** One run's `llm_judge` evaluator over the coordinator's own proxy. */
export function embeddedJudge(
  proxy: Pick<ModelProxy, "url" | "providers" | "withJudgeToken">,
  source: LeaseTokenSource & {
    judgeCatalog: (workflow: CompiledWorkflow, selector?: string) => readonly CatalogEntry[];
  },
  runId: string,
): GateEvaluator {
  return {
    kinds: ["llm_judge"],
    tier: "judge",
    async evaluate(ctx) {
      const { workflow } = await source.runConfig(runId);
      const selector = (ctx.gate.spec as { model?: string }).model;
      const catalog = source.judgeCatalog(workflow, selector);
      const selection = selectModel(catalog, selector, {});
      if (!selection.ok)
        return {
          result: selection.result,
          summary: `${selection.summary}; the model proxy has keys for: ${proxy.providers.join(", ")}`,
        };
      try {
        return await proxy.withJudgeToken(source, runId, (token) =>
          judgeEvaluator({
            model: createProxyJudgeModel({ proxyUrl: proxy.url, token }),
            catalog,
          }).evaluate(ctx),
        );
      } catch (error) {
        return {
          result: "error",
          summary: "The judge couldn't use the model proxy",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
