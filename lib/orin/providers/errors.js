// One error shape for every AI provider, so Sorin's loop handles them alike.
//   connection — couldn't reach the service
//   rate       — busy / over the (free-tier) limit / temporarily unavailable
//   auth       — key missing, wrong or not allowed
//   model      — this model doesn't exist (any more) or isn't available
//   other      — anything else the service rejected
export class ProviderError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = status;
  }
}
