// CPU-only algorithms. Inputs are equally spaced observations, oldest first.
// No business logic, storage, provider SDK or external services.
export const MODEL_VERSION = "2026.12.1";
const tail = (values, n) => values.slice(-n);
const sum = (values) => values.reduce((a, b) => a + b, 0);
export const mean = (values) => values.length ? sum(values) / values.length : 0;
export const round = (n) => Math.round(n * 100) / 100;
const sequence = (steps, f) => Array.from({ length: steps }, (_, i) => f(i + 1));

export function quantile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const before = Math.floor(index);
  return sorted[before] + (sorted[Math.ceil(index)] - sorted[before]) * (index - before);
}

function linearSlope(values) {
  const x = (values.length - 1) / 2;
  const y = mean(values);
  let cov = 0, varX = 0;
  values.forEach((n, i) => { cov += (i - x) * (n - y); varX += (i - x) ** 2; });
  return varX ? cov / varX : 0;
}

function ets(values, alpha, beta = 0) {
  let level = values[0] || 0, trend = 0, loss = 0;
  for (const value of values.slice(1)) {
    const previous = level;
    loss += (value - level - trend) ** 2;
    level = alpha * value + (1 - alpha) * (level + trend);
    trend = beta * (level - previous) + (1 - beta) * trend;
  }
  return { level, trend, loss };
}

function autoEts(values) {
  const candidates = [0.15, 0.3, 0.6].flatMap((a) => [0, 0.15].map((b) => {
    const fit = ets(values, a, b);
    return { ...fit, score: values.length * Math.log(Math.max(fit.loss / values.length, 1e-9)) + 2 * (b ? 4 : 2) };
  }));
  return candidates.sort((a, b) => a.score - b.score)[0];
}

// A small nonseasonal ARIMA grid: AR(1), random walk, and I(1) with drift.
// Parameters use only observations known at the origin.
function smallArima(values, steps) {
  const level = mean(values);
  let cov = 0, variance = 0, arLoss = 0, walkLoss = 0, driftLoss = 0;
  const drift = (values.at(-1) - values[0]) / (values.length - 1);
  for (let i = 1; i < values.length; i++) {
    cov += (values[i] - level) * (values[i - 1] - level);
    variance += (values[i - 1] - level) ** 2;
  }
  const phi = variance ? Math.max(-0.98, Math.min(0.98, cov / variance)) : 0;
  for (let i = 1; i < values.length; i++) {
    arLoss += (values[i] - level - phi * (values[i - 1] - level)) ** 2;
    walkLoss += (values[i] - values[i - 1]) ** 2;
    driftLoss += (values[i] - values[i - 1] - drift) ** 2;
  }
  const models = [
    { loss: walkLoss, k: 1, forecast: () => values.at(-1) },
    { loss: driftLoss, k: 2, forecast: (h) => values.at(-1) + drift * Math.min(h, 28) },
    { loss: arLoss, k: 3, forecast: (h) => level + phi ** h * (values.at(-1) - level) },
  ];
  const score = ({ loss, k }) => values.length * Math.log(Math.max(loss / values.length, 1e-9)) + 2 * k;
  return sequence(steps, models.sort((a, b) => score(a) - score(b))[0].forecast);
}

export const names = {
  mean: "Historical average",
  weighted: "Weighted moving average",
  smoothing: "Exponential smoothing",
  seasonal: "Seasonal naive",
  ets: "Automatic ETS (small grid)",
  arima: "Automatic ARIMA (small grid)",
  theta: "Automatic Theta (small grid)",
  incumbent: "Weekday run rate",
  croston: "Croston",
  sba: "Croston SBA",
  tsb: "TSB",
};

const LEVEL_MODELS = {
  mean: (values, steps) => sequence(steps, () => mean(values)),
  weighted: (values, steps) => {
    const recent = tail(values, 28);
    const level = sum(recent.map((v, i) => v * (i + 1))) / (recent.length * (recent.length + 1) / 2);
    return sequence(steps, () => level);
  },
  smoothing: (values, steps) => { const { level } = ets(values, 0.2); return sequence(steps, () => level); },
  seasonal: (values, steps) => { const week = tail(values, 7); return sequence(steps, (h) => week[(h - 1) % 7]); },
  ets: (values, steps) => {
    const { level, trend } = autoEts(values);
    return sequence(steps, (h) => level + trend * (1 - 0.9 ** h) / 0.1);
  },
  arima: smallArima,
  theta: (values, steps) => {
    // Blend simple exponential smoothing with a partial linear trend.
    const slope = linearSlope(values);
    const fit = [0.15, 0.35, 0.65].map((a) => ets(values, a)).sort((a, b) => a.loss - b.loss)[0];
    return sequence(steps, (h) => fit.level + 0.5 * slope * Math.min(h, 28));
  },
  incumbent: (values, steps) => {
    const recent = tail(values, 28);
    const long = tail(values, 91);
    const level = values.length >= 56 ? 0.6 * mean(recent) + 0.4 * mean(long) : mean(recent);
    const weekdays = tail(values, 84);
    const overall = mean(weekdays);
    const previous = mean(values.slice(Math.max(0, values.length - 56), -28));
    const growth = values.length >= 49 && previous > 0 ? Math.max(-0.3, Math.min(0.3, mean(recent) / previous - 1)) : 0;
    return sequence(steps, (h) => {
      const observations = weekdays.filter((_, i) => i % 7 === (weekdays.length + h - 1) % 7);
      const weight = observations.length / (observations.length + 4);
      const factor = weekdays.length >= 21 && overall > 0 ? 1 + weight * (mean(observations) / overall - 1) : 1;
      return level * factor * (1 + growth / 2);
    });
  },
};

function intermittent(values, method) {
  const alpha = 0.15;
  let size = 0, gap = 0, interval = 0, probability = 0;
  for (const n of values) {
    interval++;
    if (n > 0) {
      size = size ? size + alpha * (n - size) : n;
      if (!gap) probability = 1 / interval;
      gap = gap ? gap + alpha * (interval - gap) : interval;
      interval = 0;
    }
    if (gap) probability += alpha * ((n > 0 ? 1 : 0) - probability);
  }
  return method === "tsb" ? size * probability : gap ? size / gap * (method === "sba" ? 1 - alpha / 2 : 1) : 0;
}

function errors(folds, baselineScale) {
  const absolute = sum(folds.map(({ error }) => Math.abs(error)));
  const total = sum(folds.map(({ actual }) => Math.abs(actual)));
  const n = folds.length;
  return {
    samples: n, mae: round(absolute / n), rmse: round(Math.sqrt(mean(folds.map(({ error }) => error ** 2)))),
    wape: total ? round(100 * absolute / total) : null,
    mase: baselineScale ? round(absolute / n / baselineScale) : null,
    bias: round(mean(folds.map(({ error }) => error))),
  };
}

/** Rolling-origin, nonoverlapping holdouts. Returns a forecast only with usable evidence. */
export function selectForecast(values, steps, { sparse = false, active = [], window = 7 } = {}) {
  const history = values.slice(-365).map(Number);
  const min = sparse ? 28 : 35;
  const events = history.filter((x) => x > 0).length;
  if (history.some((v) => !Number.isFinite(v)) || history.length < min || events < (sparse ? 3 : 8)) {
    return { available: false, version: MODEL_VERSION, observations: history.length, events, reason: "Insufficient recorded history" };
  }
  const width = Math.max(1, Math.min(28, window));
  const folds = [];
  for (let end = history.length - width; end >= (sparse ? 14 : 21) && folds.length < 12; end -= width) folds.unshift(end);
  // Daily training still needs several origins even for long horizons.
  if (folds.length < 3 && width > 1) return selectForecast(history, steps, { sparse, active, window: Math.floor(width / 2) });
  if (folds.length < 3) return { available: false, version: MODEL_VERSION, observations: history.length, events, reason: "Too few test windows" };
  const algorithms = sparse ? ["mean", "croston", "sba", "tsb"]
    : ["mean", "incumbent", "weighted", "smoothing", "seasonal", ...(history.length >= 180 && events >= 50 ? ["ets", "arima", "theta"] : [])];
  const forecast = (method, train, steps) => {
    const model = LEVEL_MODELS[method];
    return (model ? model(train, steps) : Array(steps).fill(intermittent(train, method))).map((value) => Math.max(0, value));
  };
  // Evaluate totals over the test window rather than optimizing individual zero days.
  const referenceSize = folds[0];
  const scale = mean(history.slice(1, referenceSize).map((v, i) => Math.abs(v - history[i]))) * width;
  const scores = algorithms.map((method) => {
    const results = folds.map((end) => {
      const actual = sum(history.slice(end, end + width));
      const predicted = sum(forecast(method, history.slice(0, end), width));
      return { actual, error: predicted - actual };
    });
    const residuals = results.map((r) => -r.error);
    // Interval coverage is evaluated using errors from earlier holdouts only.
    const covered = residuals.slice(3).map((r, i) => {
      const previous = residuals.slice(0, i + 3);
      return r >= Math.min(0, quantile(previous, 0.1)) && r <= Math.max(0, quantile(previous, 0.9));
    });
    return { method, ...errors(results, scale), coverage: covered.length ? round(100 * mean(covered.map(Number))) : null, residuals };
  });
  const simple = scores[0];
  const incumbent = scores.find((score) => score.method === "incumbent");
  const reference = incumbent && (incumbent.mae === 0 || simple.mae >= incumbent.mae * 0.97) ? incumbent : simple;
  const best = [...scores].sort((a, b) => a.mae - b.mae || a.rmse - b.rmse)[0];
  // Keep the simple baseline unless the candidate lowers held-out MAE by 3%.
  const chosen = best.mae < reference.mae * 0.97 ? best : reference;
  const daily = forecast(chosen.method, history, steps).map((v, i) => active[i] === false ? 0 : v);
  return {
    available: true, version: MODEL_VERSION, method: chosen.method, observations: history.length, events, window: width,
    daily, backtest: scores.map(({ residuals, ...score }) => score),
    interval: folds.length >= 6 ? { lowError: Math.min(0, quantile(chosen.residuals, 0.1)), highError: Math.max(0, quantile(chosen.residuals, 0.9)) } : null,
  };
}

export function projectRange(model, expected, activeDays) {
  if (!model.interval || activeDays <= 0) return { low: null, high: null };
  const factor = Math.sqrt(activeDays / model.window);
  return { low: round(Math.max(0, expected + model.interval.lowError * factor)), high: round(expected + model.interval.highError * factor) };
}
