# Forecast validation

This offline benchmark evaluates demand forecasts using independently generated synthetic facility/medicine series. It does not use API-seeded histories or network data, and the synthetic results are not observed field data, clinical evidence, or a guarantee of real-world performance.

Run from the repository root:

```sh
.venv/bin/python apps/api/forecast_validation.py --days 224 --seed 202604
.venv/bin/python -m pytest apps/api/test_forecast_validation.py -q
```

The benchmark requires scikit-learn, already declared in `apps/api/requirements.txt`. The default simulation takes 16 independently seeded series through 224 days and prints the seed, series patterns, explicit shock windows, evaluation origins, aggregate metrics, paired intervals, and pre-/during-/post-shock MAE. Repeating the command with the same options reproduces the report.

## Methods and safeguards

At each expanding chronological origin, the benchmark fits on the series prefix only and forecasts the next seven days; origins advance every fourteen days from 84 training days. It compares:

- A production-equivalent random forest using the same 80-tree scikit-learn configuration and day/weekday/cyclic features as `apps/api/main.py`.
- A lag-aware random-forest candidate using pooled training rows with lag-1/7/14 demand, trailing 7-/28-day mean and 28-day standard deviation, series identity, and weekday. Its seven-day path is recursive: each next lag window can include only earlier observations in the training prefix or the candidate's own previous predictions.
- Seven-day seasonal naive, seven-day rolling mean, and 28-day rolling mean.

The candidate and production-equivalent model are explicit offline implementations, not calls to the API's private training function. Keep the production-equivalent implementation synchronized if production changes. The candidate needs at least 35 past observations, uses scikit-learn already installed for the API, and is not integrated into `main.py`.

## Reproducible reference run

Command: `.venv/bin/python apps/api/forecast_validation.py --days 224 --seed 202604`. This generated 16 series (four seasonal, four intermittent, two sparse, two trend, two zero-heavy, and two shock); 1,120 daily forecast observations and 160 forecast windows per method.

| Method | Daily MAE | Proxy stockout windows | Proxy unmet demand |
|---|---:|---:|---:|
| Lag-aware random-forest candidate | 3.7429 | 48.75% | 10.91% |
| Production-equivalent random forest | 4.2960 | 36.88% | 9.36% |
| 7-day seasonal naive | 4.1692 | 50.62% | 15.40% |
| 7-day rolling mean | 3.8430 | 50.62% | 15.61% |
| 28-day rolling mean | **3.6777** | 50.00% | 12.74% |

Paired candidate-minus-comparator MAE differences use 2,000 deterministic bootstrap resamples of the 16 series (negative favors the candidate):

| Comparator | Difference | 95% paired-series bootstrap interval |
|---|---:|---:|
| Production-equivalent random forest | -0.5531 | [-1.0350, -0.2075] |
| 7-day seasonal naive | -0.4263 | [-0.7398, -0.1365] |
| 7-day rolling mean | -0.1001 | [-0.3867, 0.1493] |
| 28-day rolling mean | +0.0652 | [-0.0924, 0.1970] |

The candidate improves on the production-equivalent forest and seasonal naive in this run, but does not establish a reliable win over the strongest MAE baseline (28-day mean): its point estimate is slightly worse and the paired interval includes zero. It also does not have the lowest stockout proxies. **Do not integrate or claim a forecasting improvement from this evidence.** A future integration would need to share the lag-feature/training implementation with production, define cold-history and retraining behavior, and re-evaluate on independent real operational data before deployment claims.

For the two shocked series only, windows classified as entirely pre-shock (3 series-windows), overlapping the explicit shock (3), or beginning after shock end (14) had the following MAE:

| Method | Pre-shock | During shock | Post-shock |
|---|---:|---:|---:|
| Lag-aware random forest | 0.9805 | 9.0667 | 1.7750 |
| Production-equivalent random forest | 1.1620 | 8.7849 | 2.8214 |
| 7-day seasonal naive | 1.5190 | 9.8239 | 2.1066 |
| 7-day rolling mean | 0.9560 | 8.5953 | **1.5091** |
| 28-day rolling mean | 0.9884 | **7.8633** | 2.4739 |

There are only two shocked series, so phase-level confidence intervals would be misleading and are not reported. The paired aggregate bootstrap interval resamples synthetic series, not independent days; it represents uncertainty only within this fixed generated scenario. Stockout proxies treat forecast seven-day demand as available inventory and count realized demand above it; they omit on-hand stock, expiry, lead times, transfers, reserves, and replenishment, so they are not operational stockout estimates. The benchmark also does not evaluate the API's local deterministic-trend fallback.
