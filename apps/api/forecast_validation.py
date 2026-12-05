"""Offline chronological benchmark for Fieldnote's synthetic demand forecaster."""

from __future__ import annotations

import argparse
import json
import math
import random
from collections import Counter
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Sequence


FACILITIES = ("Harbor Clinic", "Elm Hospital", "North Center", "South Clinic")
MEDICINES = (
    "Amoxicillin 500 mg",
    "Oral rehydration salts",
    "Human insulin 100 IU/mL",
    "Artemether-lumefantrine 20/120 mg",
)
PATTERNS = ("seasonal", "trend", "sparse", "intermittent", "zero_heavy", "shock")
WEEKDAY_FACTORS = (1.12, 1.04, 1.02, 1.0, 1.04, 0.91, 0.87)


# this record keeps each generated pattern's scenario explicit in benchmark output
@dataclass(frozen=True)
class PatternSpec:
    family: str
    daily_scale: float
    shock_start: int | None = None
    shock_length: int = 0
    shock_multiplier: float = 1.0


# this dataset carries generated histories and their known simulation provenance
@dataclass(frozen=True)
class SyntheticDemand:
    start_date: date
    series: dict[str, tuple[float, ...]]
    patterns: dict[str, PatternSpec]
    seed: int


# this generator creates deterministic varied demand without using application seed data
def generate_synthetic_demand(days: int = 224, seed: int = 202604, start_date: date = date(2024, 1, 1)) -> SyntheticDemand:
    if days < 112:
        raise ValueError("days must allow at least 84 training days and four evaluation origins")
    if seed < 0:
        raise ValueError("seed must be nonnegative")

    seed_source = random.Random(seed)
    series: dict[str, tuple[float, ...]] = {}
    patterns: dict[str, PatternSpec] = {}
    for facility_index, facility in enumerate(FACILITIES):
        for medicine_index, medicine in enumerate(MEDICINES):
            key = f"{facility}|{medicine}"
            family = PATTERNS[(facility_index * 3 + medicine_index * 2) % len(PATTERNS)]
            scale = (5.0 + medicine_index * 2.5) * (0.72 + facility_index * 0.21)
            shock_start = None
            shock_length = 0
            shock_multiplier = 1.0
            if family == "shock":
                shock_start = seed_source.randint(max(84, days // 2), days - 22)
                shock_length = seed_source.randint(10, 21)
                shock_multiplier = seed_source.choice((2.0, 2.8, 3.5))
            spec = PatternSpec(family, scale, shock_start, shock_length, shock_multiplier)
            patterns[key] = spec
            source = random.Random(seed_source.getrandbits(64))
            values = []
            for day_index in range(days):
                weekday = (start_date + timedelta(days=day_index)).weekday()
                ordinary = scale * WEEKDAY_FACTORS[weekday]
                if family == "seasonal":
                    demand = ordinary * (1 + 0.16 * math.sin(2 * math.pi * day_index / 28))
                    demand = max(0.0, source.gauss(demand, max(0.7, demand * 0.16)))
                elif family == "trend":
                    level = ordinary * (0.65 + 0.8 * day_index / max(1, days - 1))
                    demand = max(0.0, source.gauss(level, max(0.8, level * 0.2)))
                elif family == "sparse":
                    demand = max(0.0, source.gauss(ordinary * source.uniform(0.6, 1.4), 1.0)) if source.random() < 0.38 else 0.0
                elif family == "intermittent":
                    demand = source.uniform(scale * 0.8, scale * 3.8) if source.random() < 0.19 else 0.0
                elif family == "zero_heavy":
                    demand = max(0.0, source.gauss(ordinary, 1.2)) if source.random() < 0.24 else 0.0
                else:
                    demand = max(0.0, source.gauss(ordinary, max(0.8, ordinary * 0.18)))
                    if shock_start is not None and shock_start <= day_index < shock_start + shock_length:
                        demand *= shock_multiplier
                values.append(round(demand, 4))
            series[key] = tuple(values)
    return SyntheticDemand(start_date, series, patterns, seed)


# this feature builder mirrors the deployed model's identity and calendar inputs
def _production_features(series_index: int, day_index: int, current_date: date) -> list[float]:
    return [
        series_index,
        day_index,
        current_date.weekday(),
        math.sin(day_index / 8),
        math.cos(day_index / 8),
    ]


# this forecaster mirrors the production random forest while accepting history only
def forecast_from_history(
    histories: dict[str, Sequence[float]],
    start_date: date,
    horizon: int = 7,
) -> dict[str, tuple[float, ...]]:
    if not histories or horizon < 1:
        raise ValueError("histories and a positive horizon are required")
    lengths = {len(history) for history in histories.values()}
    if len(lengths) != 1 or not lengths or next(iter(lengths)) < 1:
        raise ValueError("all series must have the same nonempty history length")
    if any(not math.isfinite(float(value)) or float(value) < 0 for history in histories.values() for value in history):
        raise ValueError("history values must be finite and nonnegative")

    try:
        from sklearn.ensemble import RandomForestRegressor
    except ImportError as exc:
        raise RuntimeError("scikit-learn is required; install apps/api/requirements.txt") from exc

    ordered_keys = tuple(histories)
    history_length = next(iter(lengths))
    features = []
    targets = []
    for day_index in range(history_length):
        current_date = start_date + timedelta(days=day_index)
        for series_index, key in enumerate(ordered_keys):
            features.append(_production_features(series_index, day_index, current_date))
            targets.append(float(histories[key][day_index]))
    model = RandomForestRegressor(n_estimators=80, min_samples_leaf=3, random_state=17, n_jobs=1)
    model.fit(features, targets)

    future_features = [
        _production_features(
            series_index,
            history_length + offset,
            start_date + timedelta(days=history_length + offset),
        )
        for series_index in range(len(ordered_keys))
        for offset in range(horizon)
    ]
    predictions = model.predict(future_features)
    return {
        key: tuple(max(0.1, float(value)) for value in predictions[index * horizon:(index + 1) * horizon])
        for index, key in enumerate(ordered_keys)
    }


# this baseline repeats the latest observed demand from the same weekday
def seasonal_naive(history: Sequence[float], horizon: int = 7) -> tuple[float, ...]:
    if not history or horizon < 1:
        raise ValueError("history and a positive horizon are required")
    return tuple(max(0.1, float(history[-7 + offset % 7])) if len(history) >= 7 else max(0.1, float(history[-1])) for offset in range(horizon))


# this baseline extends a trailing window average across the forecast horizon
def rolling_mean(history: Sequence[float], horizon: int = 7, window: int = 28) -> tuple[float, ...]:
    if not history or horizon < 1 or window < 1:
        raise ValueError("history, positive horizon, and positive window are required")
    mean = sum(float(value) for value in history[-window:]) / min(window, len(history))
    return (max(0.1, mean),) * horizon


# this metric helper measures error and forecast-sized stockout exposure honestly
def summarize_metrics(
    actuals: Sequence[float],
    predictions: Sequence[float],
    actual_window_totals: Sequence[float],
    predicted_window_totals: Sequence[float],
) -> dict[str, float | int]:
    if len(actuals) != len(predictions) or not actuals:
        raise ValueError("actuals and predictions must have the same nonzero length")
    if len(actual_window_totals) != len(predicted_window_totals) or not actual_window_totals:
        raise ValueError("window totals must have the same nonzero length")
    values = (*actuals, *predictions, *actual_window_totals, *predicted_window_totals)
    if any(not math.isfinite(float(value)) or float(value) < 0 for value in values):
        raise ValueError("metric inputs must be finite and nonnegative")
    mae = sum(abs(float(actual) - float(prediction)) for actual, prediction in zip(actuals, predictions)) / len(actuals)
    stockout_windows = sum(actual > prediction for actual, prediction in zip(actual_window_totals, predicted_window_totals))
    actual_total = sum(float(value) for value in actual_window_totals)
    unmet_total = sum(max(0.0, float(actual) - float(prediction)) for actual, prediction in zip(actual_window_totals, predicted_window_totals))
    return {
        "mae": round(mae, 4),
        "observations": len(actuals),
        "windows": len(actual_window_totals),
        "stockout_proxy_window_rate": round(stockout_windows / len(actual_window_totals), 4),
        "stockout_proxy_unmet_demand_rate": round(unmet_total / actual_total, 4) if actual_total else 0.0,
    }


# this boundary isolates every forecast from its held-out observations
def forecast_at_origin(dataset: SyntheticDemand, origin: int, horizon: int = 7) -> dict[str, tuple[float, ...]]:
    if origin < 1 or horizon < 1 or any(origin + horizon > len(values) for values in dataset.series.values()):
        raise ValueError("origin and horizon must select a nonempty in-range forecast window")
    histories = {key: values[:origin] for key, values in dataset.series.items()}
    return forecast_from_history(histories, dataset.start_date, horizon)


# this evaluator fits each method afresh at chronological origins before scoring unseen weeks
def evaluate_forecasts(
    dataset: SyntheticDemand,
    min_train_days: int = 84,
    horizon: int = 7,
    origin_stride: int = 14,
) -> dict[str, object]:
    if min_train_days < 28 or horizon < 1 or origin_stride < 1:
        raise ValueError("training window must be at least 28 days and horizon and stride must be positive")
    days = {len(values) for values in dataset.series.values()}
    if len(days) != 1 or not dataset.series:
        raise ValueError("dataset must contain equally sized demand series")
    day_count = next(iter(days))
    origins = tuple(range(min_train_days, day_count - horizon + 1, origin_stride))
    if not origins:
        raise ValueError("dataset is too short for the requested training window and horizon")

    actuals: dict[str, list[float]] = {name: [] for name in ("production_random_forest", "seasonal_naive_7day", "rolling_mean_7day", "rolling_mean_28day")}
    predictions: dict[str, list[float]] = {name: [] for name in actuals}
    actual_windows: dict[str, list[float]] = {name: [] for name in actuals}
    predicted_windows: dict[str, list[float]] = {name: [] for name in actuals}

    for origin in origins:
        histories = {key: values[:origin] for key, values in dataset.series.items()}
        model_predictions = forecast_at_origin(dataset, origin, horizon)
        for key, values in dataset.series.items():
            history = histories[key]
            actual_window = values[origin:origin + horizon]
            method_predictions = {
                "production_random_forest": model_predictions[key],
                "seasonal_naive_7day": seasonal_naive(history, horizon),
                "rolling_mean_7day": rolling_mean(history, horizon, 7),
                "rolling_mean_28day": rolling_mean(history, horizon, 28),
            }
            for name, forecast in method_predictions.items():
                actuals[name].extend(actual_window)
                predictions[name].extend(forecast)
                actual_windows[name].append(sum(actual_window))
                predicted_windows[name].append(sum(forecast))

    metrics = {
        name: summarize_metrics(actuals[name], predictions[name], actual_windows[name], predicted_windows[name])
        for name in actuals
    }
    family_counts = Counter(spec.family for spec in dataset.patterns.values())
    shock_count = sum(spec.family == "shock" for spec in dataset.patterns.values())
    return {
        "dataset": {
            "name": "independently generated synthetic facility-medicine demand",
            "seed": dataset.seed,
            "days": day_count,
            "series": len(dataset.series),
            "pattern_series_counts": dict(sorted(family_counts.items())),
            "explicit_shock_series": shock_count,
            "shock_windows": [
                {"series": key, "start_day": spec.shock_start, "length_days": spec.shock_length, "multiplier": spec.shock_multiplier}
                for key, spec in dataset.patterns.items()
                if spec.shock_start is not None
            ],
        },
        "evaluation": {
            "method": "expanding-window rolling origin; forecasts only see the prefix before each origin",
            "training_days_at_first_origin": min_train_days,
            "origins": list(origins),
            "origin_stride_days": origin_stride,
            "forecast_horizon_days": horizon,
            "stockout_proxy": "each forecast's 7-day total is treated as available inventory; an event occurs when realized demand exceeds it, and unmet-demand rate is the aggregate shortfall divided by actual demand",
        },
        "methods": {
            "production_random_forest": "Production-equivalent scikit-learn RandomForestRegressor (80 trees, min_samples_leaf=3, random_state=17) and the same series/day/weekday/sin/cos features as apps/api/main.py.",
            "seasonal_naive_7day": "Repeats the observed demand from the corresponding weekday seven days earlier.",
            "rolling_mean_7day": "Repeats the trailing 7-observation average.",
            "rolling_mean_28day": "Repeats the trailing 28-observation average.",
        },
        "metrics": metrics,
        "caveats": [
            "All demand is generated by this module with a disclosed seed; it is not observed field data or clinical evidence.",
            "The random forest and feature construction mirror production but are duplicated here, so keep them synchronized if production changes.",
            "This benchmark requires scikit-learn and does not evaluate the API's local deterministic trend fallback.",
            "The stockout proxy ignores real inventory, expiry, procurement lead times, transfers, reserves, and replenishment; it is not an operational stockout estimate.",
            "Results depend on the chosen synthetic pattern mix and fixed random seed; they do not establish generalization to real facilities.",
        ],
    }


# this command makes the benchmark reproducible from a checkout without network access
def main() -> None:
    parser = argparse.ArgumentParser(description="Run the standalone synthetic forecasting benchmark")
    parser.add_argument("--days", type=int, default=224)
    parser.add_argument("--seed", type=int, default=202604)
    arguments = parser.parse_args()
    report = evaluate_forecasts(generate_synthetic_demand(days=arguments.days, seed=arguments.seed))
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
