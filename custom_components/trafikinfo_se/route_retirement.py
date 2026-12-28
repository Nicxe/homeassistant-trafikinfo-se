"""Calendar and legacy entry detection for the TravelTimeRoute phase-out."""

from collections.abc import Mapping
from datetime import UTC, datetime
from enum import Enum, auto

from homeassistant.config_entries import ConfigEntry
from homeassistant.util import dt as dt_util

from .const import (
    CONF_ENTRY_KIND,
    CONF_ROUTE_ID,
    ENTRY_KIND_INCIDENT,
    ENTRY_KIND_ROAD_CONDITION,
    ENTRY_KIND_TRAFFIC_FLOW,
    ENTRY_KIND_TRAVEL_TIME_ROUTE,
)

# Midnight in Stockholm on 1 February (CET) and 1 May (CEST), respectively.
ROUTE_DATA_END = datetime(2027, 1, 31, 23, tzinfo=UTC)
ROUTE_TRANSITION_END = datetime(2027, 4, 30, 22, tzinfo=UTC)


class RoutePhase(Enum):
    """What a saved route can still provide."""

    WARNING = auto()
    UNAVAILABLE = auto()
    RETIRED = auto()


def get_route_phase() -> RoutePhase:
    """Return the current phase independently of the configured HA timezone."""
    now = dt_util.utcnow()
    if now < ROUTE_DATA_END:
        return RoutePhase.WARNING
    if now < ROUTE_TRANSITION_END:
        return RoutePhase.UNAVAILABLE
    return RoutePhase.RETIRED


def is_route_data(data: Mapping[str, object]) -> bool:
    """Recognize legacy routes before falling back to an incident entry."""
    kind = data.get(CONF_ENTRY_KIND)
    if kind in (
        ENTRY_KIND_INCIDENT,
        ENTRY_KIND_ROAD_CONDITION,
        ENTRY_KIND_TRAFFIC_FLOW,
    ):
        return False
    return kind == ENTRY_KIND_TRAVEL_TIME_ROUTE or CONF_ROUTE_ID in data


def is_route_entry(entry: ConfigEntry) -> bool:
    """Identify a saved route even before migration to version 7."""
    return is_route_data(entry.data)
