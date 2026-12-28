"""Sensor platform for Trafikinfo SE."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import hashlib
import logging
from typing import Any
from urllib.parse import quote

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import UnitOfSpeed, UnitOfTime
from homeassistant.core import HomeAssistant
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity
from homeassistant.util import dt as dt_util, slugify

from .__init__ import TrafikinfoConfigEntry
from .const import (
    ATTRIBUTION,
    CONF_DISMISSED_EVENTS,
    CONF_MESSAGE_TYPES,
    CONF_ROUTE_ID,
    CONF_ROUTE_NAME,
    DEFAULT_MESSAGE_TYPES,
    DOMAIN,
    ENTRY_KIND_ROAD_CONDITION,
    ENTRY_KIND_TRAFFIC_FLOW,
    ENTRY_KIND_TRAVEL_TIME_ROUTE,
    KNOWN_TRAVEL_TIME_ROUTE_STATUSES,
    TRAFIKVERKET_ICONS_BASE_URL,
)
from .coordinator import TrafikinfoCoordinator, TrafikinfoData
from .road_condition import (
    ROAD_CONDITION_DIFFICULT,
    ROAD_CONDITION_ICE_SNOW,
    ROAD_CONDITION_NORMAL,
    ROAD_CONDITION_STATES,
    ROAD_CONDITION_VERY_DIFFICULT,
    RoadCondition,
    RoadConditionCoordinator,
    RoadConditionSnapshot,
)
from .route_retirement import RoutePhase, get_route_phase
from .traffic_flow import (
    TRAFFIC_FLOW_BASELINE_ENABLED,
    TRAFFIC_FLOW_QUALITY_BAD,
    TRAFFIC_FLOW_QUALITY_DEGRADED,
    TRAFFIC_FLOW_QUALITY_GOOD,
    TRAFFIC_FLOW_QUALITY_STALE,
    TRAFFIC_FLOW_QUALITY_STATES,
    TrafficFlowCoordinator,
    TrafficFlowSnapshot,
)
from .travel_time_route import TravelTimeRouteCoordinator, TravelTimeRouteSnapshot

_LOGGER = logging.getLogger(__name__)

MESSAGE_TYPES: list[str] = [
    "Viktig trafikinformation",
    "Hinder",
    "Olycka",
    "Restriktion",
    "Trafikmeddelande",
    "Vägarbete",
]

# Keep MESSAGE_TYPES in sync with DEFAULT_MESSAGE_TYPES (used for UI options defaults).
# If they diverge, prefer DEFAULT_MESSAGE_TYPES.
if MESSAGE_TYPES != DEFAULT_MESSAGE_TYPES:
    MESSAGE_TYPES = list(DEFAULT_MESSAGE_TYPES)

# Map known MessageTypeValue (code values) into our 7 stable categories.
# Note: MessageType is typically Swedish category text (e.g. "Olycka"),
# while MessageTypeValue is a more fine-grained English code (e.g. "Accident").
MESSAGE_TYPE_VALUE_TO_CATEGORY: dict[str, str] = {
    # Olycka
    "Accident": "Olycka",
    # Hinder
    "GeneralObstruction": "Hinder",
    # Vägarbete
    "MaintenanceWorks": "Vägarbete",
    # Trafikmeddelande (many subtypes)
    "VehicleObstruction": "Trafikmeddelande",
    "AnimalPresenceObstruction": "Trafikmeddelande",
    "RoadsideAssistance": "Trafikmeddelande",
    "SpeedManagement": "Trafikmeddelande",
    "ReroutingManagement": "Trafikmeddelande",
    "EnvironmentalObstruction": "Trafikmeddelande",
    "RoadOrCarriagewayOrLaneManagement": "Trafikmeddelande",
}

MESSAGE_TYPE_ICONS: dict[str, str] = {
    "Viktig trafikinformation": "mdi:alert-octagon",
    "Hinder": "mdi:alert-decagram-outline",
    "Olycka": "mdi:alert",
    "Restriktion": "mdi:road-variant",
    "Trafikmeddelande": "mdi:message-text",
    "Vägarbete": "mdi:traffic-cone",
}

MESSAGE_TYPE_COLORS: dict[str, str] = {
    "Viktig trafikinformation": "#b71c1c",
    "Hinder": "#ef6c00",
    "Olycka": "#4e342e",
    "Restriktion": "#6a1b9a",
    "Trafikmeddelande": "#2e7d32",
    "Vägarbete": "#f9a825",
}


@dataclass(frozen=True, kw_only=True)
class TrafikinfoSensorEntityDescription(SensorEntityDescription):
    """Describes Trafikinfo sensor entity."""

    message_type: str
    icon_mdi: str
    badge_color: str
    icon_id_fallback: str | None = None


SENSOR_DESCRIPTIONS: dict[str, TrafikinfoSensorEntityDescription] = {
    "Viktig trafikinformation": TrafikinfoSensorEntityDescription(
        key="viktig_trafikinformation",
        translation_key="viktig_trafikinformation",
        message_type="Viktig trafikinformation",
        icon_mdi="mdi:alert-octagon",
        badge_color="#b71c1c",
        icon_id_fallback="emergencyInformation",
        state_class=SensorStateClass.MEASUREMENT,
    ),
    "Hinder": TrafikinfoSensorEntityDescription(
        key="hinder",
        translation_key="hinder",
        message_type="Hinder",
        icon_mdi="mdi:alert-decagram-outline",
        badge_color="#ef6c00",
        icon_id_fallback="trafficMessagePlanned",
        state_class=SensorStateClass.MEASUREMENT,
    ),
    "Olycka": TrafikinfoSensorEntityDescription(
        key="olycka",
        translation_key="olycka",
        message_type="Olycka",
        icon_mdi="mdi:alert",
        badge_color="#4e342e",
        icon_id_fallback="roadAccident",
        state_class=SensorStateClass.MEASUREMENT,
    ),
    "Restriktion": TrafikinfoSensorEntityDescription(
        key="restriktion",
        translation_key="restriktion",
        message_type="Restriktion",
        icon_mdi="mdi:road-variant",
        badge_color="#6a1b9a",
        icon_id_fallback="trafficMessagePlanned",
        state_class=SensorStateClass.MEASUREMENT,
    ),
    "Trafikmeddelande": TrafikinfoSensorEntityDescription(
        key="trafikmeddelande",
        translation_key="trafikmeddelande",
        message_type="Trafikmeddelande",
        icon_mdi="mdi:message-text",
        badge_color="#2e7d32",
        icon_id_fallback=None,
        state_class=SensorStateClass.MEASUREMENT,
    ),
    "Vägarbete": TrafikinfoSensorEntityDescription(
        key="vagarbete",
        translation_key="vagarbete",
        message_type="Vägarbete",
        icon_mdi="mdi:traffic-cone",
        badge_color="#f9a825",
        icon_id_fallback=None,
        state_class=SensorStateClass.MEASUREMENT,
    ),
}


# Category -> Trafikverket IconId (stable, from Icon dataset)
CATEGORY_ICON_ID: dict[str, str] = {
    "Olycka": "roadAccident",
    "Hinder": "trafficMessagePlanned",
    "Viktig trafikinformation": "emergencyInformation",
    "Restriktion": "trafficMessagePlanned",
}


def _svg_badge_data_uri(label: str, *, bg: str) -> str:
    """Small inline SVG badge as a data URI (works as entity_picture)."""
    label = (label or "?")[:2]
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">'
        f'<circle cx="32" cy="32" r="30" fill="{bg}"/>'
        f'<text x="32" y="39" text-anchor="middle" font-size="28" '
        f'font-family="Arial, Helvetica, sans-serif" fill="#fff">{label}</text>'
        f"</svg>"
    )
    # Encode strictly to avoid broken images in some browsers/cards.
    return "data:image/svg+xml;charset=utf-8," + quote(svg, safe="")


def _fallback_picture_for_category(category: str | None) -> str:
    cat = category or "T"
    bg = MESSAGE_TYPE_COLORS.get(cat, "#616161")
    # Use a short label to keep it readable in small cards
    label_map = {
        "Viktig trafikinformation": "!",
        "Hinder": "H",
        "Olycka": "O",
        "Restriktion": "R",
        "Trafikmeddelande": "T",
        "Vägarbete": "V",
    }
    return _svg_badge_data_uri(label_map.get(cat, cat[:1]), bg=bg)


def _category_picture_url(
    coordinator: TrafikinfoCoordinator, category: str
) -> str | None:
    """Return best URL for a category picture (local cached if available)."""
    icon_id = CATEGORY_ICON_ID.get(category)
    if not icon_id:
        return None
    local = coordinator.get_local_icon_url(icon_id)
    if isinstance(local, str) and local:
        return local
    remote = coordinator.get_remote_icon_url(icon_id)
    return remote if isinstance(remote, str) and remote else None


def _category_for_event(event: Any) -> str | None:
    """Resolve one of MESSAGE_TYPES for a TrafikinfoEvent-like object."""
    # Prefer Swedish category text when it matches our known stable categories.
    msg_type = getattr(event, "message_type", None)
    if isinstance(msg_type, str) and msg_type in set(MESSAGE_TYPES):
        return msg_type

    # Map more fine-grained code values to categories.
    msg_value = getattr(event, "message_type_value", None)
    if isinstance(msg_value, str):
        mapped = MESSAGE_TYPE_VALUE_TO_CATEGORY.get(msg_value)
        if mapped:
            return mapped

    # If we still don't know: fall back to MessageType if it's set (even if unexpected),
    # otherwise keep it unclassified.
    if isinstance(msg_type, str) and msg_type.strip():
        return msg_type.strip()

    return None


def _minutes_from_seconds(value: float | None) -> float | None:
    """Convert seconds to minutes with stable sensor precision."""
    if value is None:
        return None
    return round(float(value) / 60, 1)


def _datetime_attr(value: datetime | None) -> str | None:
    """Serialize datetimes for state attributes."""
    if isinstance(value, datetime):
        return value.isoformat()
    return None


def _normalize_route_status(value: str | None) -> str | None:
    """Normalize TravelTimeRoute status values to lowercase strings."""
    if not isinstance(value, str):
        return None
    normalized = value.strip().lower()
    return normalized or None


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TrafikinfoConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    """Set up sensor(s) from a config entry."""
    if entry.runtime_data.entry_kind == ENTRY_KIND_ROAD_CONDITION:
        coordinator = entry.runtime_data.road_condition_coordinator
        if coordinator is None:
            _LOGGER.error(
                "Missing RoadCondition coordinator for entry %s", entry.entry_id
            )
            return
        async_add_entities(
            [
                TrafikinfoRoadConditionSensor(entry, coordinator),
                TrafikinfoRoadConditionHazardCountSensor(entry, coordinator),
            ]
        )
        return

    if entry.runtime_data.entry_kind == ENTRY_KIND_TRAFFIC_FLOW:
        coordinator = entry.runtime_data.traffic_flow_coordinator
        if coordinator is None:
            _LOGGER.error(
                "Missing TrafficFlow coordinator for entry %s", entry.entry_id
            )
            return
        flow_entities: list[SensorEntity] = [
            TrafikinfoTrafficFlowRateSensor(entry, coordinator),
            TrafikinfoTrafficFlowSpeedSensor(entry, coordinator),
            TrafikinfoTrafficFlowQualitySensor(entry, coordinator),
        ]
        if TRAFFIC_FLOW_BASELINE_ENABLED:
            flow_entities.extend(
                TrafikinfoTrafficFlowComparisonSensor(entry, coordinator, description)
                for description in TRAFFIC_FLOW_COMPARISON_SENSORS
            )
        async_add_entities(flow_entities)
        return

    if entry.runtime_data.entry_kind == ENTRY_KIND_TRAVEL_TIME_ROUTE:
        coordinator = entry.runtime_data.travel_time_route_coordinator
        if coordinator is None:
            _LOGGER.error(
                "Missing TravelTimeRoute coordinator for entry %s", entry.entry_id
            )
            return
        async_add_entities(
            [
                TrafikinfoTravelTimeRouteTravelTimeSensor(entry, coordinator),
                TrafikinfoTravelTimeRouteDelaySensor(entry, coordinator),
                TrafikinfoTravelTimeRouteStatusSensor(entry, coordinator),
            ]
        )
        return

    coordinator: TrafikinfoCoordinator = entry.runtime_data.coordinator
    enabled = entry.options.get(
        CONF_MESSAGE_TYPES, entry.data.get(CONF_MESSAGE_TYPES, DEFAULT_MESSAGE_TYPES)
    )
    if not isinstance(enabled, list) or not enabled:
        enabled = list(DEFAULT_MESSAGE_TYPES)
    enabled_set = set(enabled)

    entities: list[SensorEntity] = []
    for msg_type in DEFAULT_MESSAGE_TYPES:
        if msg_type in enabled_set and msg_type in SENSOR_DESCRIPTIONS:
            description = SENSOR_DESCRIPTIONS[msg_type]
            entities.append(
                TrafikinfoMessageTypeSensor(entry, coordinator, description)
            )
    async_add_entities(entities)


class TrafikinfoRoadConditionEntity(
    CoordinatorEntity[RoadConditionCoordinator], SensorEntity
):
    """Base entity for Trafikverket RoadCondition data."""

    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(
        self,
        entry: ConfigEntry,
        coordinator: RoadConditionCoordinator,
        *,
        key: str,
        translation_key: str,
        icon: str,
    ) -> None:
        super().__init__(coordinator)
        self._entry = entry
        self._attr_unique_id = f"{entry.entry_id}_road_condition_{key}"
        self._attr_translation_key = translation_key
        self._attr_icon = icon
        self._attr_suggested_object_id = f"{DOMAIN}_road_condition_{key}"

    @property
    def device_info(self) -> DeviceInfo:
        return DeviceInfo(
            identifiers={(DOMAIN, f"{self._entry.entry_id}_road_condition")},
            entry_type=DeviceEntryType.SERVICE,
            name=self._entry.title,
            manufacturer="Trafikverket",
            model="Väglag",
        )

    @property
    def _snapshot(self) -> RoadConditionSnapshot | None:
        return self.coordinator.data


class TrafikinfoRoadConditionSensor(TrafikinfoRoadConditionEntity):
    """Primary enum sensor for the worst current road condition."""

    _attr_device_class = SensorDeviceClass.ENUM
    _unrecorded_attributes = frozenset({"conditions"})
    _event_name = f"{DOMAIN}_road_condition"

    def __init__(
        self, entry: ConfigEntry, coordinator: RoadConditionCoordinator
    ) -> None:
        super().__init__(
            entry,
            coordinator,
            key="state",
            translation_key="road_condition",
            icon="mdi:road-variant",
        )
        self._diff_initialized = False
        self._last_hazard_signatures: dict[str, str] = {}

    @property
    def native_value(self) -> str | None:
        snapshot = self._snapshot
        return snapshot.worst_state if snapshot is not None else None

    @property
    def options(self) -> list[str]:
        return list(ROAD_CONDITION_STATES)

    @property
    def icon(self) -> str:
        state = self.native_value
        if state == ROAD_CONDITION_NORMAL:
            return "mdi:road-variant"
        if state == ROAD_CONDITION_DIFFICULT:
            return "mdi:weather-partly-snowy-rainy"
        if state == ROAD_CONDITION_VERY_DIFFICULT:
            return "mdi:alert-octagon-outline"
        if state == ROAD_CONDITION_ICE_SNOW:
            return "mdi:snowflake-alert"
        return "mdi:road-variant"

    def _condition_dict(self, condition: RoadCondition) -> dict[str, Any]:
        return condition.as_dict(distance_km=self.coordinator.distance_km(condition))

    def _maybe_fire_events(self) -> None:
        snapshot = self._snapshot
        if snapshot is None:
            return
        hazards = {
            condition.condition_id: condition
            for condition in snapshot.conditions
            if condition.is_hazardous
        }
        signatures = {
            condition_id: condition.signature()
            for condition_id, condition in hazards.items()
        }
        if not self._diff_initialized:
            self._diff_initialized = True
            self._last_hazard_signatures = signatures
            return

        previous = self._last_hazard_signatures
        received_at = dt_util.utcnow().isoformat(timespec="seconds")
        for condition_id, signature in signatures.items():
            if previous.get(condition_id) == signature:
                continue
            condition = hazards[condition_id]
            self.hass.bus.async_fire(
                self._event_name,
                {
                    "entry_id": self._entry.entry_id,
                    "entry_title": self._entry.title,
                    "entity_id": getattr(self, "entity_id", None),
                    "condition_id": condition_id,
                    "change_type": "added"
                    if condition_id not in previous
                    else "updated",
                    "received_at": received_at,
                    "condition": self._condition_dict(condition),
                },
            )
        self._last_hazard_signatures = signatures

    def _handle_coordinator_update(self) -> None:
        self._maybe_fire_events()
        super()._handle_coordinator_update()

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        snapshot = self._snapshot
        attributes: dict[str, Any] = {
            "attribution": ATTRIBUTION,
            "conditions_total": 0,
            "hazardous_sections": 0,
            "max_items": self.coordinator.max_items,
            "filter_mode": self.coordinator.filter_mode,
            "counties": self.coordinator.counties,
            "filter_roads": self.coordinator.filter_roads,
            "latitude": self.coordinator.latitude,
            "longitude": self.coordinator.longitude,
            "radius_km": self.coordinator.radius_km,
            "last_modified": None,
            "last_change_id": None,
            "conditions": [],
        }
        if snapshot is None:
            return attributes

        max_items = max(0, self.coordinator.max_items)
        selected = snapshot.conditions[:max_items] if max_items else []
        attributes.update(
            {
                "conditions_total": snapshot.total_count,
                "hazardous_sections": snapshot.hazardous_count,
                "last_modified": _datetime_attr(snapshot.last_modified),
                "last_change_id": snapshot.last_change_id,
                "conditions": [
                    self._condition_dict(condition) for condition in selected
                ],
            }
        )
        return attributes


class TrafikinfoRoadConditionHazardCountSensor(TrafikinfoRoadConditionEntity):
    """Number of non-normal RoadCondition sections."""

    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(
        self, entry: ConfigEntry, coordinator: RoadConditionCoordinator
    ) -> None:
        super().__init__(
            entry,
            coordinator,
            key="hazardous_sections",
            translation_key="hazardous_road_sections",
            icon="mdi:alert-circle-outline",
        )

    @property
    def native_value(self) -> int | None:
        snapshot = self._snapshot
        return snapshot.hazardous_count if snapshot is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        snapshot = self._snapshot
        return {
            "attribution": ATTRIBUTION,
            "conditions_total": snapshot.total_count if snapshot else 0,
            "last_modified": _datetime_attr(snapshot.last_modified)
            if snapshot
            else None,
        }


class TrafikinfoTrafficFlowEntity(
    CoordinatorEntity[TrafficFlowCoordinator], SensorEntity
):
    """Base entity for one selected Trafikverket TrafficFlow site."""

    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(
        self,
        entry: ConfigEntry,
        coordinator: TrafficFlowCoordinator,
        *,
        key: str,
        translation_key: str,
        icon: str,
    ) -> None:
        super().__init__(coordinator)
        self._entry = entry
        self._attr_unique_id = f"{entry.entry_id}_traffic_flow_{key}"
        self._attr_translation_key = translation_key
        self._attr_icon = icon
        self._attr_suggested_object_id = f"{DOMAIN}_traffic_flow_{key}"

    @property
    def device_info(self) -> DeviceInfo:
        return DeviceInfo(
            identifiers={(DOMAIN, f"{self._entry.entry_id}_traffic_flow")},
            entry_type=DeviceEntryType.SERVICE,
            name=self._entry.title,
            manufacturer="Trafikverket",
            model="Trafikflöde",
        )

    @property
    def _snapshot(self) -> TrafficFlowSnapshot | None:
        return self.coordinator.data

    def _common_attributes(self) -> dict[str, Any]:
        snapshot = self._snapshot
        return {
            "attribution": ATTRIBUTION,
            "site_ids": list(self.coordinator.site_ids),
            "site_label": self.coordinator.site_label,
            "latitude": self.coordinator.latitude,
            "longitude": self.coordinator.longitude,
            "measurement_time": _datetime_attr(snapshot.measurement_time)
            if snapshot
            else None,
            "data_age_minutes": snapshot.data_age_minutes if snapshot else None,
            "data_quality": snapshot.data_quality if snapshot else None,
            "valid_measurement_count": snapshot.valid_measurement_count
            if snapshot
            else 0,
            "total_measurement_count": snapshot.total_measurement_count
            if snapshot
            else 0,
            "last_modified": _datetime_attr(snapshot.last_modified)
            if snapshot
            else None,
            "last_change_id": snapshot.last_change_id if snapshot else None,
        }


class TrafikinfoTrafficFlowRateSensor(TrafikinfoTrafficFlowEntity):
    """Total current traffic flow over usable lane detectors."""

    _attr_native_unit_of_measurement = "vehicles/h"
    _attr_state_class = SensorStateClass.MEASUREMENT
    _unrecorded_attributes = frozenset({"measurements", "baseline_comparison"})

    def __init__(self, entry: ConfigEntry, coordinator: TrafficFlowCoordinator) -> None:
        super().__init__(
            entry,
            coordinator,
            key="rate",
            translation_key="traffic_flow_rate",
            icon="mdi:counter",
        )

    @property
    def native_value(self) -> int | None:
        snapshot = self._snapshot
        return snapshot.total_flow_rate if snapshot is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        attributes = self._common_attributes()
        snapshot = self._snapshot
        now = dt_util.utcnow()
        attributes["measurements"] = (
            [item.as_dict(now=now) for item in snapshot.measurements]
            if snapshot
            else []
        )
        if TRAFFIC_FLOW_BASELINE_ENABLED and snapshot and snapshot.comparison:
            attributes["baseline_comparison"] = snapshot.comparison.as_dict()
        return attributes


class TrafikinfoTrafficFlowSpeedSensor(TrafikinfoTrafficFlowEntity):
    """Flow-weighted average speed over usable lane detectors."""

    _attr_device_class = SensorDeviceClass.SPEED
    _attr_native_unit_of_measurement = UnitOfSpeed.KILOMETERS_PER_HOUR
    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(self, entry: ConfigEntry, coordinator: TrafficFlowCoordinator) -> None:
        super().__init__(
            entry,
            coordinator,
            key="speed",
            translation_key="traffic_flow_speed",
            icon="mdi:speedometer",
        )

    @property
    def native_value(self) -> float | None:
        snapshot = self._snapshot
        return snapshot.weighted_average_speed if snapshot is not None else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return self._common_attributes()


class TrafikinfoTrafficFlowQualitySensor(TrafikinfoTrafficFlowEntity):
    """Worst current source quality or freshness state for the selected site."""

    _attr_device_class = SensorDeviceClass.ENUM

    def __init__(self, entry: ConfigEntry, coordinator: TrafficFlowCoordinator) -> None:
        super().__init__(
            entry,
            coordinator,
            key="quality",
            translation_key="traffic_flow_quality",
            icon="mdi:check-decagram-outline",
        )

    @property
    def native_value(self) -> str | None:
        snapshot = self._snapshot
        return snapshot.data_quality if snapshot is not None else None

    @property
    def options(self) -> list[str]:
        return list(TRAFFIC_FLOW_QUALITY_STATES)

    @property
    def icon(self) -> str:
        quality = self.native_value
        if quality == TRAFFIC_FLOW_QUALITY_GOOD:
            return "mdi:check-decagram-outline"
        if quality == TRAFFIC_FLOW_QUALITY_DEGRADED:
            return "mdi:alert-circle-outline"
        if quality == TRAFFIC_FLOW_QUALITY_STALE:
            return "mdi:clock-alert-outline"
        if quality == TRAFFIC_FLOW_QUALITY_BAD:
            return "mdi:close-octagon-outline"
        return "mdi:help-circle-outline"

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return self._common_attributes()


TRAFFIC_FLOW_COMPARISON_SENSORS = (
    SensorEntityDescription(
        key="flow_reference",
        translation_key="traffic_flow_reference",
        native_unit_of_measurement="vehicles/h",
        icon="mdi:counter",
    ),
    SensorEntityDescription(
        key="speed_reference",
        translation_key="traffic_flow_speed_reference",
        native_unit_of_measurement=UnitOfSpeed.KILOMETERS_PER_HOUR,
        device_class=SensorDeviceClass.SPEED,
        icon="mdi:speedometer",
    ),
    SensorEntityDescription(
        key="flow_deviation_percent",
        translation_key="traffic_flow_deviation",
        native_unit_of_measurement="%",
        state_class=SensorStateClass.MEASUREMENT,
        icon="mdi:compare-horizontal",
    ),
    SensorEntityDescription(
        key="speed_deviation_percent",
        translation_key="traffic_flow_speed_deviation",
        native_unit_of_measurement="%",
        state_class=SensorStateClass.MEASUREMENT,
        icon="mdi:compare-horizontal",
    ),
)


class TrafikinfoTrafficFlowComparisonSensor(TrafikinfoTrafficFlowEntity):
    """A reference or deviation, registered only after the adapter is verified."""

    def __init__(
        self,
        entry: ConfigEntry,
        coordinator: TrafficFlowCoordinator,
        description: SensorEntityDescription,
    ) -> None:
        super().__init__(
            entry,
            coordinator,
            key=description.key,
            translation_key=description.translation_key,
            icon=description.icon,
        )
        self.entity_description = description

    @property
    def native_value(self) -> float | None:
        snapshot = self._snapshot
        comparison = snapshot.comparison if snapshot else None
        if not TRAFFIC_FLOW_BASELINE_ENABLED or comparison is None:
            return None
        if comparison.status != "valid":
            return None
        return getattr(comparison, self.entity_description.key)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        snapshot = self._snapshot
        comparison = snapshot.comparison if snapshot else None
        return {
            "attribution": ATTRIBUTION,
            "comparison_status": comparison.status if comparison else None,
            "matched_detector_count": comparison.matched_detector_count
            if comparison
            else None,
            "expected_detector_count": comparison.expected_detector_count
            if comparison
            else None,
        }


class TrafikinfoTravelTimeRouteEntity(
    CoordinatorEntity[TravelTimeRouteCoordinator], SensorEntity
):
    """Base entity for TravelTimeRoute sensors."""

    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(
        self,
        entry: ConfigEntry,
        coordinator: TravelTimeRouteCoordinator,
        *,
        key: str,
        translation_key: str,
        icon: str,
    ) -> None:
        super().__init__(coordinator)
        self._entry = entry
        self._route_id = str(
            entry.data.get(CONF_ROUTE_ID, coordinator.route_id)
        ).strip()
        route_name = entry.data.get(CONF_ROUTE_NAME) or entry.title or self._route_id
        self._route_name = str(route_name).strip() or self._route_id
        self._attr_unique_id = (
            f"{entry.entry_id}_travel_time_route_{self._route_id}_{key}"
        )
        self._attr_translation_key = translation_key
        self._attr_icon = icon
        self._attr_suggested_object_id = (
            f"{DOMAIN}_route_{slugify(self._route_id)}_{slugify(key)}"
        )

    @property
    def device_info(self) -> DeviceInfo:
        return DeviceInfo(
            identifiers={
                (
                    DOMAIN,
                    f"{self._entry.entry_id}_travel_time_route_{self._route_id}",
                )
            },
            entry_type=DeviceEntryType.SERVICE,
            name=self._entry.title or self._route_name,
            manufacturer="Trafikverket",
            model="Restid",
        )

    @property
    def available(self) -> bool:
        return (
            get_route_phase() is RoutePhase.WARNING
            and self.coordinator.last_update_success
        )

    @property
    def _snapshot(self) -> TravelTimeRouteSnapshot | None:
        if get_route_phase() is not RoutePhase.WARNING:
            return None
        return self.coordinator.data


class TrafikinfoTravelTimeRouteTravelTimeSensor(TrafikinfoTravelTimeRouteEntity):
    """Primary TravelTimeRoute sensor with the current travel time."""

    _attr_native_unit_of_measurement = UnitOfTime.MINUTES
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_suggested_display_precision = 1
    _unrecorded_attributes = frozenset({"geometry_wgs84"})

    def __init__(
        self, entry: ConfigEntry, coordinator: TravelTimeRouteCoordinator
    ) -> None:
        super().__init__(
            entry,
            coordinator,
            key="travel_time",
            translation_key="travel_time",
            icon="mdi:timer-outline",
        )

    @property
    def native_value(self) -> float | None:
        snapshot = self._snapshot
        if snapshot is None:
            return None
        return _minutes_from_seconds(snapshot.travel_time_s)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        snapshot = self._snapshot
        attrs: dict[str, Any] = {
            "attribution": ATTRIBUTION,
            "route_id": self._route_id,
            "route_name": self._route_name,
        }
        if snapshot is None:
            return attrs

        attrs.update(
            {
                "county_no": snapshot.county_no,
                "speed_kmh": round(snapshot.speed_kmh, 1)
                if snapshot.speed_kmh is not None
                else None,
                "length_m": round(snapshot.length_m, 1)
                if snapshot.length_m is not None
                else None,
                "free_flow_time_min": _minutes_from_seconds(
                    snapshot.free_flow_travel_time_s
                ),
                "expected_free_flow_time_min": _minutes_from_seconds(
                    snapshot.expected_free_flow_travel_time_s
                ),
                "measure_time": _datetime_attr(snapshot.measure_time),
                "modified_time": _datetime_attr(snapshot.modified_time),
                "geometry_wgs84": snapshot.geometry_wgs84,
                "delay_min": _minutes_from_seconds(snapshot.delay_s),
                "delay_percent": round(snapshot.delay_percent, 1)
                if snapshot.delay_percent is not None
                else None,
                "traffic_status": _normalize_route_status(snapshot.traffic_status),
            }
        )
        return attrs


class TrafikinfoTravelTimeRouteDelaySensor(TrafikinfoTravelTimeRouteEntity):
    """Sensor showing current delay versus free-flow travel time."""

    _attr_native_unit_of_measurement = UnitOfTime.MINUTES
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_suggested_display_precision = 1

    def __init__(
        self, entry: ConfigEntry, coordinator: TravelTimeRouteCoordinator
    ) -> None:
        super().__init__(
            entry,
            coordinator,
            key="delay",
            translation_key="delay",
            icon="mdi:clock-fast",
        )

    @property
    def native_value(self) -> float | None:
        snapshot = self._snapshot
        if snapshot is None:
            return None
        return _minutes_from_seconds(snapshot.delay_s)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        snapshot = self._snapshot
        attrs: dict[str, Any] = {
            "attribution": ATTRIBUTION,
            "route_id": self._route_id,
            "route_name": self._route_name,
        }
        if snapshot is None:
            return attrs

        attrs["free_flow_time_min"] = _minutes_from_seconds(
            snapshot.free_flow_travel_time_s
        )
        attrs["traffic_status"] = _normalize_route_status(snapshot.traffic_status)
        return attrs


class TrafikinfoTravelTimeRouteStatusSensor(TrafikinfoTravelTimeRouteEntity):
    """Enum sensor exposing the current traffic status for a route."""

    _attr_device_class = SensorDeviceClass.ENUM

    def __init__(
        self, entry: ConfigEntry, coordinator: TravelTimeRouteCoordinator
    ) -> None:
        super().__init__(
            entry,
            coordinator,
            key="traffic_status",
            translation_key="traffic_status",
            icon="mdi:traffic-light",
        )

    @property
    def native_value(self) -> str | None:
        snapshot = self._snapshot
        if snapshot is None:
            return None
        return _normalize_route_status(snapshot.traffic_status)

    @property
    def options(self) -> list[str]:
        options = list(KNOWN_TRAVEL_TIME_ROUTE_STATUSES)
        current = self.native_value
        if current and current not in options:
            options.append(current)
        return options

    @property
    def icon(self) -> str:
        status = self.native_value
        if status == "freeflow":
            return "mdi:traffic-light-outline"
        if status == "heavy":
            return "mdi:traffic-light"
        if status == "congested":
            return "mdi:car-brake-alert"
        return "mdi:traffic-light"


class TrafikinfoMessageTypeSensor(
    CoordinatorEntity[TrafikinfoCoordinator], SensorEntity
):
    """Sensor showing number of active traffic events for a specific MessageType."""

    entity_description: TrafikinfoSensorEntityDescription
    _attr_has_entity_name = False
    _unrecorded_attributes = frozenset({"events"})
    _EVENT_PUBLISH_TYPES = {"Hinder", "Olycka"}

    def __init__(
        self,
        entry: ConfigEntry,
        coordinator: TrafikinfoCoordinator,
        entity_description: TrafikinfoSensorEntityDescription,
    ) -> None:
        super().__init__(coordinator)
        self.entity_description = entity_description
        self._entry = entry
        self._message_type = entity_description.message_type
        self._attr_name = self._message_type

        # Unique ID preserved for backward compatibility
        self._attr_unique_id = (
            f"{entry.entry_id}_message_type_{slugify(self._message_type)}"
        )
        self._attr_icon = entity_description.icon_mdi

        self._incident_bus_name: str | None = None
        self._diff_initialized: bool = False
        # incident_key -> signature (used to detect new/changed incidents)
        self._last_incident_signatures: dict[str, str] = {}
        if self._message_type in self._EVENT_PUBLISH_TYPES:
            # Per-incident event (fires once per new/changed incident)
            # - trafikinfo_se_hinder_incident
            # - trafikinfo_se_olycka_incident
            self._incident_bus_name = f"{DOMAIN}_{slugify(self._message_type)}_incident"

    @property
    def device_info(self) -> DeviceInfo:
        return DeviceInfo(
            identifiers={(DOMAIN, self._entry.entry_id)},
            entry_type=DeviceEntryType.SERVICE,
            name=self._entry.title,
            manufacturer="Trafikverket",
            model="Trafikhändelser",
        )

    def _get_dismissed_events(self) -> dict[str, dict]:
        """Get dismissed events from entry options."""
        dismissed = self._entry.options.get(CONF_DISMISSED_EVENTS, {})
        if not isinstance(dismissed, dict):
            return {}
        return dismissed

    def _is_event_dismissed(self, event: Any) -> bool:
        """Check if an event is currently dismissed."""
        dismissed = self._get_dismissed_events()
        if not dismissed:
            return False

        event_key = self._incident_key(event)
        if not event_key or event_key not in dismissed:
            return False

        dismissed_info = dismissed[event_key]
        if not isinstance(dismissed_info, dict):
            return True  # Dismissed without signature

        stored_signature = dismissed_info.get("signature")
        if not stored_signature:
            # Permanent dismiss (no signature stored)
            return True

        # Check if event has been updated (signature changed)
        current_signature = self._incident_signature(event)
        return stored_signature == current_signature

    def _filtered_events(self) -> list[Any]:
        data: TrafikinfoData | None = self.coordinator.data
        if not data:
            return []
        # Group into stable categories using MessageType when possible, otherwise map
        # MessageTypeValue (code values) into categories.
        out = []
        for e in data.events:
            if _category_for_event(e) == self._message_type:
                out.append(e)
        return out

    def _visible_events(self) -> list[Any]:
        """Get filtered events excluding dismissed ones."""
        events = self._filtered_events()
        return [e for e in events if not self._is_event_dismissed(e)]

    def _dismissed_count(self) -> int:
        """Count how many filtered events are currently dismissed."""
        events = self._filtered_events()
        return sum(1 for e in events if self._is_event_dismissed(e))

    def _incident_key(self, event: Any) -> str | None:
        """Stable key for one incident."""
        dev_id = getattr(event, "deviation_id", None)
        if isinstance(dev_id, str) and dev_id:
            return dev_id
        sit_id = getattr(event, "situation_id", None)
        if isinstance(sit_id, str) and sit_id:
            return sit_id
        # Fallback: this should be rare, but avoid crashing.
        msg = getattr(event, "message", None)
        head = getattr(event, "header", None)
        if isinstance(msg, str) and msg:
            return hashlib.sha1(f"{head}|{msg}".encode()).hexdigest()
        return None

    def _incident_signature(self, event: Any) -> str:
        """Signature that changes when an incident changes."""
        # Prefer timestamps that usually change on updates.
        parts: list[str] = []
        for attr in (
            "modified_time",
            "version_time",
            "publication_time",
            "end_time",
            "start_time",
        ):
            v = getattr(event, attr, None)
            try:
                parts.append(v.isoformat() if hasattr(v, "isoformat") else str(v))
            except Exception:
                parts.append(str(v))
        # Include key text to catch changes even if timestamps are missing.
        for attr in (
            "severity_code",
            "severity_text",
            "message_type",
            "message_type_value",
            "header",
            "message",
        ):
            v = getattr(event, attr, None)
            parts.append(str(v) if v is not None else "")
        return "|".join(parts)

    def _incident_dict(self, event: Any) -> dict[str, Any]:
        """Convert one incident to dict including distance_km if available."""
        try:
            d = event.as_dict() if hasattr(event, "as_dict") else {}
        except Exception:
            d = {}
        dist = self.coordinator.event_distance_km(event)
        if dist is not None:
            d["distance_km"] = round(float(dist), 2)
        return d

    def _maybe_fire_event(self) -> None:
        """Publish one event per new/changed incident (hinder/olycka only)."""
        if not self._incident_bus_name:
            return
        data: TrafikinfoData | None = self.coordinator.data
        if not data:
            return

        filtered = self._filtered_events()
        cur: dict[str, str] = {}
        cur_events_by_key: dict[str, Any] = {}
        for e in filtered:
            k = self._incident_key(e)
            if not k:
                continue
            cur_events_by_key[k] = e
            cur[k] = self._incident_signature(e)

        if not self._diff_initialized:
            # Avoid startup spam: establish baseline on first publish.
            self._diff_initialized = True
            self._last_incident_signatures = cur
            return

        prev = self._last_incident_signatures
        added_or_changed: list[str] = []
        for k, sig in cur.items():
            if k not in prev or prev.get(k) != sig:
                added_or_changed.append(k)

        received_at = dt_util.utcnow().isoformat(timespec="seconds")
        # Fire one event per new/changed incident (most useful for notifications).
        for k in added_or_changed[:200]:
            e = cur_events_by_key.get(k)
            if e is None:
                continue
            payload = {
                "entry_id": self._entry.entry_id,
                "entry_title": self._entry.title,
                "entity_id": getattr(self, "entity_id", None),
                "message_type": self._message_type,
                "incident_key": k,
                "change_type": "added" if k not in prev else "updated",
                "received_at": received_at,
                "incident": self._incident_dict(e),
            }
            try:
                self.hass.bus.async_fire(self._incident_bus_name, payload)
            except Exception:
                _LOGGER.debug("Failed to publish %s incident", self._incident_bus_name)

        self._last_incident_signatures = cur

    def _handle_coordinator_update(self) -> None:
        # Fire event before writing state so listeners can react immediately to the update.
        self._maybe_fire_event()
        super()._handle_coordinator_update()

    @property
    def native_value(self) -> int | None:
        if not self.coordinator.data:
            return None
        return len(self._visible_events())

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        attrs: dict[str, Any] = {"attribution": ATTRIBUTION}
        data: TrafikinfoData | None = self.coordinator.data
        if not data:
            return attrs

        # Expose a simple icon URL surface for dashboards/templates.
        # Note: we intentionally do not set the HA `entity_picture` property anymore
        # (always use MDI icon), but we keep URLs in attributes for users who want them.
        picture_url = _category_picture_url(self.coordinator, self._message_type)
        # Always expose the URL in attributes so users can use it in templates/cards.
        entity_picture_attr = picture_url

        all_filtered = self._filtered_events()
        visible = self._visible_events()
        dismissed_count = self._dismissed_count()
        sorted_events = self.coordinator.sort_events(visible)
        max_items = max(0, int(self.coordinator.max_items))
        if max_items == 0:
            events = []
        else:
            out = []
            for e in sorted_events[:max_items]:
                d = e.as_dict()
                icon_id = d.get("icon_id")
                local_icon = self.coordinator.get_local_icon_url(icon_id)
                if local_icon:
                    d["icon_url"] = local_icon
                elif icon_id:
                    d["icon_url"] = (
                        f"{TRAFIKVERKET_ICONS_BASE_URL}/{quote(icon_id, safe='')}?type=png32x32"
                    )
                elif picture_url:
                    d["icon_url"] = picture_url
                dist = self.coordinator.event_distance_km(e)
                if dist is not None:
                    # Rounded for readability in dashboards
                    d["distance_km"] = round(float(dist), 2)
                # Add event_key and signature for dismiss functionality
                event_key = self._incident_key(e)
                if event_key:
                    d["event_key"] = event_key
                    d["event_signature"] = self._incident_signature(e)
                out.append(d)
            events = out

        attrs.update(
            {
                "entry_id": self._entry.entry_id,
                "message_type": self._message_type,
                "filter_mode": getattr(self.coordinator, "filter_mode", None),
                "filter_counties": getattr(self.coordinator, "counties", None),
                "filter_roads": getattr(self.coordinator, "filter_roads", None),
                "filter_road_safety_bypass": getattr(
                    self.coordinator, "road_filter_safety_bypass", None
                ),
                "filter_center": {
                    "latitude": getattr(self.coordinator, "latitude", None),
                    "longitude": getattr(self.coordinator, "longitude", None),
                }
                if getattr(self.coordinator, "filter_mode", None) == "coordinate"
                else None,
                "filter_radius_km": getattr(self.coordinator, "radius_km", None)
                if getattr(self.coordinator, "filter_mode", None) == "coordinate"
                else None,
                "sort_mode": getattr(self.coordinator, "sort_mode", None),
                "sort_reference": {
                    "latitude": getattr(self.coordinator, "sort_latitude", None),
                    "longitude": getattr(self.coordinator, "sort_longitude", None),
                },
                "entity_picture": entity_picture_attr,
                "icon_url": picture_url,
                "events": events,
                "events_total": len(all_filtered),
                "events_visible": len(visible),
                "dismissed_count": dismissed_count,
                "max_items": max_items,
                "last_modified": data.last_modified.isoformat()
                if data.last_modified is not None
                else None,
                "last_change_id": data.last_change_id,
                "sse_url": data.sse_url,
            }
        )
        return attrs
