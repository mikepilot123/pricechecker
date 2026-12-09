import { modelChain } from "./config.js";

export function chooseModel({ thinkHarder = false, role, settings, budget }) {
  if (thinkHarder) {
    if (role !== "owner") return { error: "Turn on Admin Mode with the owner PIN to use Think harder." };
    if (!budget.advancedAllowed) return { error: "Think harder is paused: 90% of this month's AI budget is used. You can still send a regular message." };
  }
  const tier = thinkHarder ? "advanced" : "fast";
  const models = modelChain(settings, tier);
  if (!models.length) return { error: settings.provider === "openrouter"
    ? "Pick an OpenRouter model first: Sorin settings → AI & budget → OpenRouter model."
    : "No AI model is set up — the owner can choose one in Sorin settings → AI & budget." };
  return { tier, models, model: models[0], reason: thinkHarder ? "Think harder selected" : "Standard chat" };
}
