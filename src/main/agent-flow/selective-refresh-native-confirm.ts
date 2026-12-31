import type { BrowserWindow, MessageBoxOptions } from "electron";
import { nativeWorkspaceConfirmation } from "./workspace-native-confirm";
import type { RefreshConfirmation } from "./selective-refresh-access";
import {
  RefreshBoundedQuoteSchema,
  RefreshPlanSchema,
  RefreshPreviewInputSchema,
} from "../../shared/agent-flow/selective-refresh-transport";
const display = (v: unknown): string =>
  JSON.stringify(v).replace(
    /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu,
    (c) => "\\u" + c.codePointAt(0)!.toString(16).padStart(4, "0"),
  );
export function refreshReviewPages(
  input: RefreshConfirmation,
  source: "desktop" | "cli" | "mcp",
  actorFingerprint: string,
): string[] {
  const request = RefreshPreviewInputSchema.parse(input.request),
    plan = RefreshPlanSchema.parse(input.scope),
    q = RefreshBoundedQuoteSchema.parse(input.quote);
  const sections = [
    [
      "请求归属",
      display({
        source,
        actorFingerprint,
        projectId: request.projectId,
        coordinatorId: request.coordinatorId,
        runId: request.runId,
        operationId: request.operationId,
      }),
    ],
    ["主动选择的环节", display(plan.selected)],
    ["必须同时更新的依赖环节", display(plan.required)],
    ["本次允许执行的完整范围", display(plan.approvedCandidate)],
    ["不更新、保留为待刷新", display(plan.retainedStale)],
    ["当前可执行", display(plan.ready)],
    ["不执行", display(plan.skipped)],
    ["依赖证明", display(plan.reasons)],
    ["阻塞条件", display(plan.blockers)],
    [
      "费用上限与有效期",
      display({
        quote: q.quoteId,
        currency: q.currency,
        maxMinorUnits: q.maxMinorUnits,
        expiresAt: q.expiresAt,
      }),
    ],
    [
      "本次效果",
      "只允许上述精确范围与费用上限内的刷新；已有正式版本保留，禁止自动扩大范围。结果不明只核对原命令，不重新发送。",
    ],
  ];
  const pages: string[] = [];
  for (const [label, v] of sections) {
    const chars = Array.from(v),
      n = Math.max(1, Math.ceil(chars.length / 520));
    for (let i = 0; i < n; i++) {
      const part =
        "【" +
        label +
        (n > 1 ? " " + (i + 1) + "/" + n : "") +
        "】\n" +
        chars.slice(i * 520, (i + 1) * 520).join("");
      const last = pages.length - 1;
      if (last >= 0 && Array.from(pages[last] + "\n\n" + part).length <= 610)
        pages[last] += "\n\n" + part;
      else pages.push(part);
    }
  }
  return pages;
}
export async function confirmNativeRefresh(
  getWindow: () => BrowserWindow | null,
  trustedPages: readonly string[],
  input: RefreshConfirmation,
  source: "desktop" | "cli" | "mcp",
  actorFingerprint: string,
  show: (
    w: BrowserWindow,
    o: MessageBoxOptions,
  ) => Promise<{ response: number }>,
): Promise<boolean> {
  const q = RefreshBoundedQuoteSchema.safeParse(input.quote);
  if (!q.success || q.data.expiresAt <= Date.now()) return false;
  const pages = refreshReviewPages(input, source, actorFingerprint);
  return nativeWorkspaceConfirmation(
    getWindow,
    trustedPages,
    { title: "核对选择性刷新", message: "仅核对这一次刷新" },
    async (w, opts) => {
      for (let i = 0; i < pages.length; i++) {
        if (opts.signal?.aborted || q.data.expiresAt <= Date.now())
          return { response: 0 };
        const last = i === pages.length - 1;
        const r = await show(w, {
          ...opts,
          message: "核对选择性刷新（" + (i + 1) + "/" + pages.length + "）",
          detail: pages[i],
          buttons: ["不刷新", last ? "确认上述范围及费用上限" : "已核对，继续"],
          defaultId: 0,
          cancelId: 0,
        });
        if (
          r.response !== 1 ||
          opts.signal?.aborted ||
          q.data.expiresAt <= Date.now()
        )
          return { response: 0 };
      }
      return { response: 1 };
    },
  );
}
