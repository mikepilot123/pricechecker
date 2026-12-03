# Sorin predictive intelligence

## Access

Open **Accounting → Forecast & profit** with the owner PIN. Choose **Today**, a weekly or monthly window, or **Next 3 months**, and select **Sales invoiced** or **Repairs collected**. The forecast, chart, model comparison and profitability use that measure. Sorin's chat can explain the scenarios and collect context. Use **Financial simulation** when you want a numeric result for a proposed change.

Open **Predictive intelligence** to review risks, priority repairs, sales recovery, cash flow, simulations and forecast accuracy. **Forecast settings** records shop-wide operating days, closed dates, sales and profit targets, inventory budget and extra commitments. If the device already has a saved sales target, the dialog suggests it until a shared target has been saved. Enter zero for any reserve you have confirmed is unnecessary.

Open **Parts orders → Smart restock → Review demand forecast** for owner-only statistical demand and reorder guidance. The original Smart Restock workflow can still create an order record when a person submits it. The predictive screens and tools do not initiate orders, supplier messages, invoices, payments or other transactions.

## Architecture and costs

The application continues to use static hosting, the existing Node/Vercel functions and the existing Neon database. The predictive layer adds no packages, paid APIs, services, GPU work or recurring infrastructure. The native JavaScript algorithms and the existing schema validation run on CPU. GPT, Claude and Gemini remain available for conversation and interpretation through the existing routing and budget controls. The US$20 monthly default and the live owner's saved budget are untouched. Prediction generation, evaluation, simulations and daily monitoring make no LLM requests.

`lib/predictive/statistics.js` is independent of the repair shop's schema and model providers. The pipeline, restock, finance and monitoring modules adapt existing business records. Forecast settings and the latest risk snapshot are in `app_settings`. Migration `063_predictive_intelligence.sql` adds forecast vintages, assessments, a settings and forecast-action audit log, and a historical snapshot lookup index. It is additive and idempotent. The app's existing schema initializer applies the same definitions on live startup.

## How forecasts improve

The engine compares historical averages, the previous weekday run rate, weighted moving averages, exponential smoothing and seasonal naive forecasting. A small native JavaScript ETS, ARIMA and Theta parameter grid participates only once a series has at least 180 recorded calendar days and 50 nonzero days. These implementations are bounded variants with no Python dependency. Intermittent inventory demand compares Croston, Croston SBA, TSB and an average.

Each rolling fold trains on observations strictly before its test window. A replacement needs at least a 3% held-out MAE improvement over the reference. The dashboard shows MAE, RMSE, WAPE, MASE in the underlying result, bias and interval coverage when measurable. Approximate conservative and optimistic estimates come from held-out errors. The engine withholds estimates when history is too thin and withholds intervals when there are too few completed windows. Operating days and owner-entered holidays constrain new estimates. Historical public-holiday labels are not inferred.

The app caches model selection by input series, operating calendar and horizon in a bounded process cache. It stores the first available forecast per period, basis, data cutoff and model version so later reads cannot overwrite earlier predictions. The existing daily job records a small batch, scores ended periods, and stores a deduplicated risk snapshot. It does not retrain an LLM. The forecast accuracy view compares completed periods with their recorded outcomes. The model can be reselected as underlying observations change.

## Business signals and access

- **Sales and profit** use picked-up repair revenue net of refunds or invoice totals. Repair gross-profit projections require cost-confirmed repairs with sufficient coverage. The net-profit estimate subtracts projected recorded expenses.
- **Repair pipeline** uses mature status snapshots, elapsed time, deposit history and device or issue groups where there is enough data. It reports completion and collection separately, keeps cost-unknown repairs out of expected profit, and uses recorded workload and inferred parts delivery for prioritization. Brier scores use later observations and exclude tickets already used for training. Pipeline amounts are never added to projected sales.
- **Cash flow** starts from actual bank and cash ledgers. It removes internal transfers from the historical cash flows. It does not add projected repair collections or receivables on top of normal receipts. Safe-to-spend requires conservative spending evidence and explicitly configured reserves. The simulator uses the owner's amounts and affected share of receipts for spending, hiring, pricing, sales-volume and deferred-purchase scenarios.
- **Restock** uses recorded SKU movements, stock, matched incoming order lines, estimates of delivery time, purchase budget and observed costs. It keeps backorders out of available supply. The inventory return proxy uses completed single-part repairs with enough matched revenue observations. It excludes unrecorded fees, labor and overhead.
- **Recovery and risks** compare progress against the shared targets, calculate the daily requirement and indicative additional repairs, and surface actual repair or quote opportunities. Deterministic risk checks cover cash, reserves, targets, unpaid balances, overdue repairs, quotes, delayed parts, stock shortages, expenses, profit and repair intake. Owners see daily findings in the existing in-app Sorin briefing. New email or messaging schedules are not created.

The new API actions, tools and owner-only screens enforce the owner PIN and applicable device section permissions. Model-facing results emphasize aggregate values and record identifiers without customer contact data. Confirming a forecast still requires a person to choose and save it.

## Data limits

Blank values indicate unavailable evidence. The app cannot reconstruct past stockouts, historical holidays, firm supplier ETAs, complete reservation counts or approvals from free-text notes. The Parts orders payment flag records a customer collection and cannot establish supplier payables. Record extra supplier commitments in Forecast settings. Stock-part cost, overhead allocation, missing expenses, revised invoices and incomplete ledger entries limit precision. Historical backtests use recorded transaction dates and cannot reconstruct earlier versions of an edited invoice. Settled snapshots are scored against the actuals available when the daily check runs.

Larger supervised repair models remain deferred until there is adequate, consistently labeled history with reliable approval, stock and cost signals. The current repair probabilities use transparent cohorts. The API runtime is bounded by the existing deployment and depends on its daily job and existing inventory source. A failed stock check leaves the other risk checks available.

## Verification

- Run `node scripts/test-forecast.mjs` for rolling validation, missing data, owner permissions, simulation, model outputs, inventory demand, stored vintages and daily risk checks.
- Run `node scripts/test-orin.mjs`, `node scripts/test-orin-briefing.mjs`, `node scripts/test-orin-predict.mjs` and `node scripts/test-preview-read-only.mjs` to check Sorin, the briefing, autocomplete and migration safeguards.
- In a local test environment, unlock Forecast & profit, open **Predictive intelligence**, save settings, and run a parts-purchase simulation. Open **Forecast vs actual** and then review the **Demand forecast** in Smart Restock. Test staff access with the owner PIN cleared.
- A local benchmark of 100 one-year statistical fits took about 206 ms total. This measures CPU fitting without database or network latency.
