// One error shape for every AI provider, so Sorin's loop handles them alike.
//   connection — couldn't reach the service
//   rate       — busy / over the (free-tier) limit / temporarily unavailable
//   auth       — key missing, wrong or not allowed
//   model      — this model doesn't exist (any more) or isn't available
//   other      — anything else the service rejected
export class ProviderError extends Error {
  // reason: the service's own words, short and safe to show (e.g. "Developer instruction is not enabled").
  constructor(kind, message, status, reason = "") {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = status;
    this.reason = String(reason || "").replace(/\s+/g, " ").trim().slice(0, 200);
  }
}
