import { modelChain } from "./config.js";
// Chooses Haiku (Fast) or Sonnet (Advanced) for a question. Cheap rules, no
// model call. An explicit choice is honoured or refused with a reason — never
// silently swapped. Auto picks Advanced only for analytical questions, when
// this caller may use it and the month's budget is under the 90% line.
const ANALYTICAL = new RegExp([
  "\\bwhy\\b", "\\bshould\\b", "\\bcompare", "\\bforecast", "\\bpredict", "\\bprofit", "\\bmargin",
  "\\bstrateg", "\\binvest", "\\brecommend", "\\badvi[cs]e", "\\banaly", "\\binvestigat", "\\bplan\\b",
  "\\bimprove", "\\boptimi", "\\bopportunit", "\\brisk", "\\btrend", "\\bwhat if\\b", "\\bscenario",
  "\\bworth\\b", "\\bprioriti", "\\bcash ?flow", "\\bpricing\\b", "\\bunderpric", "\\bhire\\b", "\\bgrow",
  "\\boverlook", "\\bbottleneck", "\\bdiagnos[ei]", "\\bfault", "\\broot cause",
].join("|"), "i");

export function isAnalytical(question) {
  const q = String(question || "");
  return ANALYTICAL.test(q) || q.length > 240;
}

/**
 * @returns {{ tier, model, reason } | { error }}
 */
export function chooseModel({ mode = "auto", question, role, settings, budget }) {
  const mayUseAdvanced = role === "owner" || settings.employeeAdvanced;
  const chain = (tier) => modelChain(settings, tier);
  const fast = { tier: "fast", model: chain("fast")[0], models: chain("fast") };
  const advanced = { tier: "advanced", model: chain("advanced")[0], models: chain("advanced") };
  if (mode === "fast") return { ...fast, reason: "Fast selected" };
  if (mode === "advanced") {
    if (!mayUseAdvanced) return { error: "Advanced is turned off for this device. The owner can allow it in Sorin Settings." };
    if (!budget.advancedAllowed) return { error: "Advanced is paused: 90% of this month's AI budget is used. Fast still works." };
    return { ...advanced, reason: "Advanced selected" };
  }
  if (!isAnalytical(question)) return { ...fast, reason: "Auto: everyday question" };
  if (!mayUseAdvanced) return { ...fast, reason: "Auto: analytical, but Advanced is off for this device" };
  if (!budget.advancedAllowed) return { ...fast, reason: "Auto: analytical, but Advanced is paused at 90% of the budget" };
  return { ...advanced, reason: "Auto: analytical question" };
}
