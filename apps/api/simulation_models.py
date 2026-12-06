"""Validation models for deterministic simulation request replay."""

from __future__ import annotations

from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


# this action records a scenario change in chronological replay history
class ScenarioAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["scenario"]
    demand_multiplier: Annotated[float, Field(ge=0.25, le=3.0)]


# this action records an exact proposal decision for deterministic replay
class TransferAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["approve", "reject"]
    transfer_id: Annotated[str, Field(pattern=r"^TR-[0-9]{4,}$", max_length=24)]


# this state bounds client-owned history while keeping the current scenario explicit
class SimulationState(BaseModel):
    model_config = ConfigDict(extra="forbid")

    demand_multiplier: Annotated[float, Field(ge=0.25, le=3.0)] = 1.0
    actions: list[ScenarioAction | TransferAction] = Field(default_factory=list, max_length=100)
    origin_date: date | None = None

    # this validator fixes empty legacy states while rejecting dates beyond the present
    @model_validator(mode="after")
    def validate_multiplier_history(self):
        current = 1.0
        for action in self.actions:
            if isinstance(action, ScenarioAction):
                current = action.demand_multiplier
        if current != self.demand_multiplier:
            raise ValueError("demand_multiplier must match the latest scenario action")
        if self.origin_date is None and not self.actions:
            self.origin_date = date.today()
        if self.origin_date is not None and self.origin_date > date.today():
            raise ValueError("origin_date cannot be in the future")
        return self
