# Forecast validation

This is an offline, reproducible benchmark for the daily demand forecast used by the Fieldnote API. It generates its own facility/medicine series and does not read the API's seeded SQLite data, call a network service, or claim to use field or clinical observations. The generator includes weekly variation, trends, sparse and intermittent demand, zero-heavy demand, and explicit sustained shortage shocks with recorded start, length, and multiplier.

From the repository root, run:

```sh
python3 apps/api/forecast_validation.py --days 224 --seed 202604
python3 -m pytest apps/api/test_forecast_validation.py -q
```

The only non-standard-library runtime dependency is scikit-learn, already listed in `apps/api/requirements.txt`. The CLI prints a JSON report containing the generator seed and pattern counts, shock windows, chronological forecast origins, and per-method metrics. Repeating the same command with the same options produces the same scenario and evaluation.

The benchmark fits an independent copy of the production `RandomForestRegressor` configuration at each origin (80 trees, `min_samples_leaf=3`, `random_state=17`, one worker) using the production feature columns: series index, day index, weekday, and sine/cosine of day index divided by eight. It compares the resulting forecasts to a 7-day seasonal-naive baseline and 7-day and 28-day rolling means. Each origin trains only on each series' prefix; the seven subsequent days are held out, and the next origin advances by fourteen days. This is a production-equivalent reimplementation, not a call into the API's private forecasting function; if that model or its features change, update this module to match.

`mae` is daily mean absolute error over all forecast steps. The two stockout-related values are explicitly limited proxies: they treat the forecast's seven-day total as available inventory, count a proxy stockout when realized seven-day demand exceeds that forecast total, and divide the aggregate unmet units by aggregate realized demand. They do not model actual on-hand stock, expiry, lead time, transfers, reserve policy, or replenishment and must not be interpreted as operational stockout rates. The output states these assumptions and caveats so generated results are not mistaken for real-world or clinical validation.

For the reference command above, the production-equivalent forest scored MAE `4.1453`, proxy stockout windows `37.50%`, and proxy unmet demand `9.44%`. The 7-day seasonal-naive baseline scored `4.0557`, `50.00%`, and `15.08%`; the 7-day rolling mean scored `3.7574`, `50.00%`, and `15.29%`; the 28-day rolling mean scored `3.5948`, `50.62%`, and `13.11%`. Each method was evaluated on 1,120 daily forecasts and 160 seven-day windows. Thus the forest did not have the best MAE on this generated sample, although it had the lowest stockout-proxy rates; neither comparison establishes real-world performance.

## Integration

This module is intentionally standalone and does not change `apps/api/main.py` or the forecast returned by the running application. Use its command as an offline evaluation artifact during review. The parent can integrate the report into submission materials after inspecting actual output and deciding how to present synthetic-only evidence; do not present the sample report as a real-world accuracy claim.
