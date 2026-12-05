from dataclasses import replace

import pytest

from apps.api.forecast_validation import (
    SyntheticDemand,
    evaluate_forecasts,
    forecast_at_origin,
    generate_synthetic_demand,
    lag_aware_forecast_at_origin,
    paired_series_bootstrap,
    rolling_mean,
    seasonal_naive,
    summarize_metrics,
)


# this test protects the independent generator's reproducibility and scenario coverage
def test_generated_scenarios_are_reproducible_and_diverse() -> None:
    first = generate_synthetic_demand(days=112, seed=91)
    second = generate_synthetic_demand(days=112, seed=91)

    assert first.series == second.series
    assert first.patterns == second.patterns
    assert len(first.series) == 16
    assert {spec.family for spec in first.patterns.values()} == {
        "seasonal", "trend", "sparse", "intermittent", "zero_heavy", "shock"
    }
    assert all(spec.shock_start is not None and spec.shock_length > 0 for spec in first.patterns.values() if spec.family == "shock")


# this test proves held-out values cannot influence a forecast at its origin
def test_forecast_at_origin_is_invariant_to_held_out_demand() -> None:
    dataset = generate_synthetic_demand(days=112, seed=42)
    origin = 84
    changed_series = {
        key: values[:origin] + tuple(value + 1000 for value in values[origin:])
        for key, values in dataset.series.items()
    }
    changed_dataset = replace(dataset, series=changed_series)

    assert forecast_at_origin(dataset, origin) == forecast_at_origin(changed_dataset, origin)


# this test proves the lag-aware candidate also ignores every held-out value
def test_lag_aware_candidate_is_invariant_to_held_out_demand() -> None:
    dataset = generate_synthetic_demand(days=112, seed=43)
    origin = 84
    changed_series = {
        key: values[:origin] + tuple(value + 1000 for value in values[origin:])
        for key, values in dataset.series.items()
    }
    changed_dataset = replace(dataset, series=changed_series)

    assert lag_aware_forecast_at_origin(dataset, origin) == lag_aware_forecast_at_origin(changed_dataset, origin)


# this test keeps simple baselines defined for short and sparse histories
def test_baselines_handle_short_and_zero_histories() -> None:
    assert seasonal_naive((0.0, 2.0), horizon=3) == (2.0, 2.0, 2.0)
    assert rolling_mean((0.0, 0.0), horizon=2, window=7) == (0.1, 0.1)
    assert seasonal_naive((1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0), horizon=9) == (
        1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 1.0, 2.0
    )


# this test checks zero-demand stockout rates and hand-computable shortage metrics
def test_metrics_report_zero_and_positive_stockout_proxies() -> None:
    zero_report = summarize_metrics((0.0, 0.0), (0.0, 0.0), (0.0, 0.0), (0.0, 0.0))
    assert zero_report == {
        "mae": 0.0,
        "observations": 2,
        "windows": 2,
        "stockout_proxy_window_rate": 0.0,
        "stockout_proxy_unmet_demand_rate": 0.0,
    }
    report = summarize_metrics((1.0, 3.0), (2.0, 2.0), (0.0, 10.0), (1.0, 8.0))
    assert report["mae"] == 1.0
    assert report["stockout_proxy_window_rate"] == 0.5
    assert report["stockout_proxy_unmet_demand_rate"] == 0.2


# this test rejects malformed metric inputs rather than hiding invalid evaluation cases
def test_metrics_reject_mismatched_or_nonfinite_inputs() -> None:
    with pytest.raises(ValueError, match="same nonzero length"):
        summarize_metrics((1.0,), (), (1.0,), (1.0,))
    with pytest.raises(ValueError, match="finite and nonnegative"):
        summarize_metrics((1.0,), (float("nan"),), (1.0,), (1.0,))


# this test keeps paired bootstrap estimates reproducible and signed correctly
def test_paired_series_bootstrap_is_deterministic_and_reports_uncertainty() -> None:
    candidate = {"a": (2.0, 3.0), "b": (4.0, 4.0), "c": (1.0, 3.0)}
    baseline = {"a": (3.0, 4.0), "b": (5.0, 5.0), "c": (2.0, 4.0)}

    first = paired_series_bootstrap(candidate, baseline, seed=9, resamples=500)
    second = paired_series_bootstrap(candidate, baseline, seed=9, resamples=500)

    assert first == second
    assert first["candidate_minus_comparison_mae"] == -1.0
    assert first["paired_series_bootstrap_95pct_ci_low"] == -1.0
    assert first["paired_series_bootstrap_95pct_ci_high"] == -1.0
    assert first["series_resampled"] == 3
    with pytest.raises(ValueError, match="finite and nonnegative"):
        paired_series_bootstrap({"a": (float("nan"),)}, {"a": (1.0,)})


# this test validates evaluation origin chronology and public report metrics
def test_evaluation_uses_expanding_chronological_origins_and_all_methods() -> None:
    report = evaluate_forecasts(generate_synthetic_demand(days=224, seed=7))

    assert report["evaluation"]["origins"] == list(range(84, 218, 14))
    assert report["evaluation"]["forecast_horizon_days"] == 7
    assert set(report["metrics"]) == {
        "production_random_forest", "lag_aware_random_forest", "seasonal_naive_7day", "rolling_mean_7day", "rolling_mean_28day"
    }
    for metrics in report["metrics"].values():
        assert metrics["observations"] == 16 * 10 * 7
        assert 0 <= metrics["stockout_proxy_window_rate"] <= 1
        assert 0 <= metrics["stockout_proxy_unmet_demand_rate"] <= 1
    assert report["lag_aware_candidate_paired_mae_comparisons"]["rolling_mean_28day"]["series_resampled"] == 16
    assert report["shock_phase_metrics"]["pre_shock"]["methods"]["lag_aware_random_forest"]["mae"] is not None
    assert report["shock_phase_metrics"]["shock"]["methods"]["lag_aware_random_forest"]["mae"] is not None
    assert report["shock_phase_metrics"]["post_shock"]["methods"]["lag_aware_random_forest"]["mae"] is not None


# this test prevents requesting forecasts beyond the available held-out window
def test_forecast_origin_rejects_out_of_range_windows() -> None:
    dataset = SyntheticDemand(start_date=generate_synthetic_demand(days=112).start_date, series={"only": (1.0,) * 10}, patterns={}, seed=1)

    with pytest.raises(ValueError, match="in-range"):
        forecast_at_origin(dataset, origin=8, horizon=3)


# this test enforces the minimum history needed to construct all lag features
def test_evaluation_rejects_insufficient_training_history() -> None:
    dataset = generate_synthetic_demand(days=112, seed=11)

    with pytest.raises(ValueError, match="at least 35 days"):
        evaluate_forecasts(dataset, min_train_days=34)
