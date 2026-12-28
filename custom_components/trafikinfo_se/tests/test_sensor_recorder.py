from __future__ import annotations

from datetime import UTC, datetime
import logging

from homeassistant.components.recorder.db_schema import StateAttributes
from homeassistant.core import Event
from homeassistant.helpers.entity_component import EntityComponent
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator
from homeassistant.util.json import json_loads
import pytest

from custom_components.trafikinfo_se.const import CONF_ROUTE_ID, CONF_ROUTE_NAME
from custom_components.trafikinfo_se.coordinator import TrafikinfoData, TrafikinfoEvent
from custom_components.trafikinfo_se.sensor import (
    SENSOR_DESCRIPTIONS,
    TrafikinfoMessageTypeSensor,
    TrafikinfoTrafficFlowRateSensor,
    TrafikinfoTravelTimeRouteStatusSensor,
    TrafikinfoTravelTimeRouteTravelTimeSensor,
)
from custom_components.trafikinfo_se.traffic_flow import (
    TrafficFlowMeasurement,
    TrafficFlowSnapshot,
)
from custom_components.trafikinfo_se.travel_time_route import TravelTimeRouteSnapshot

_LOGGER = logging.getLogger(__name__)


class _FakeCoordinator(DataUpdateCoordinator[TrafikinfoData]):
    def __init__(self, hass, data: TrafikinfoData) -> None:
        super().__init__(hass, _LOGGER, name="trafikinfo_test", update_method=None)
        self.data = data
        self.available = True
        self._max_items = 25
        self._filter_mode = "coordinate"
        self._counties = ["all"]
        self._filter_roads = []
        self._latitude = 59.3293
        self._longitude = 18.0686
        self._radius_km = 25.0
        self._sort_mode = "relevance"
        self._sort_latitude = 59.3293
        self._sort_longitude = 18.0686

    @property
    def max_items(self) -> int:
        return self._max_items

    @property
    def filter_mode(self) -> str:
        return self._filter_mode

    @property
    def counties(self) -> list[str]:
        return self._counties

    @property
    def filter_roads(self) -> list[str]:
        return self._filter_roads

    @property
    def latitude(self) -> float:
        return self._latitude

    @property
    def longitude(self) -> float:
        return self._longitude

    @property
    def radius_km(self) -> float:
        return self._radius_km

    @property
    def sort_mode(self) -> str:
        return self._sort_mode

    @property
    def sort_latitude(self) -> float:
        return self._sort_latitude

    @property
    def sort_longitude(self) -> float:
        return self._sort_longitude

    def sort_events(self, events: list[TrafikinfoEvent]) -> list[TrafikinfoEvent]:
        return list(events)

    def event_distance_km(self, event: TrafikinfoEvent) -> float | None:
        return None

    def get_local_icon_url(self, icon_id: str | None) -> str | None:
        return None

    def get_remote_icon_url(self, icon_id: str | None) -> str | None:
        return None


class _FakeEntry:
    def __init__(self) -> None:
        self.entry_id = "test_entry_id"
        self.title = "Trafikinfo SE"
        self.options = {}
        self.data = {}


class _FakeRouteCoordinator(DataUpdateCoordinator[TravelTimeRouteSnapshot | None]):
    def __init__(self, hass, data: TravelTimeRouteSnapshot | None) -> None:
        super().__init__(
            hass, _LOGGER, name="trafikinfo_route_test", update_method=None
        )
        self.data = data
        self.available = True
        self.last_update_success = True
        self.route_id = "597"


class _FakeRouteEntry(_FakeEntry):
    def __init__(self) -> None:
        super().__init__()
        self.title = "Home commute"
        self.data = {
            CONF_ROUTE_ID: "597",
            CONF_ROUTE_NAME: "E6 Tingstadstunneln",
        }


class _FakeTrafficFlowCoordinator(DataUpdateCoordinator[TrafficFlowSnapshot]):
    def __init__(self, hass, data: TrafficFlowSnapshot) -> None:
        super().__init__(
            hass, _LOGGER, name="trafikinfo_traffic_flow_test", update_method=None
        )
        self.data = data
        self.available = True
        self.last_update_success = True
        self.site_ids = ("1001",)
        self.site_label = "0.4 km • norrgående • 1 körfält"
        self.latitude = 57.7
        self.longitude = 11.97


def _build_event() -> TrafikinfoEvent:
    return TrafikinfoEvent(
        situation_id="situation-1",
        deviation_id="deviation-1",
        icon_id="roadAccident",
        message_type="Trafikmeddelande",
        message_type_value="VehicleObstruction",
        header="Test header",
        message="Test message",
        severity_code=2,
        severity_text="Moderate",
        road_number="E4",
        road_name="E4",
        county_no=[1],
        affected_direction="Northbound",
        affected_direction_value="Northbound",
        start_time=datetime(2026, 2, 13, 10, 0, tzinfo=UTC),
        end_time=datetime(2026, 2, 13, 12, 0, tzinfo=UTC),
        valid_until_further_notice=False,
        suspended=False,
        location_descriptor="Near Stockholm",
        positional_description="Northbound lane",
        traffic_restriction_type=None,
        temporary_limit=None,
        number_of_lanes_restricted=None,
        safety_related_message=False,
        weblink="https://example.com",
        geometry_wgs84=None,
        version_time=datetime(2026, 2, 13, 10, 0, tzinfo=UTC),
        publication_time=datetime(2026, 2, 13, 10, 0, tzinfo=UTC),
        modified_time=datetime(2026, 2, 13, 10, 5, tzinfo=UTC),
    )


@pytest.mark.asyncio
async def test_events_remain_in_state_but_are_unrecorded(hass) -> None:
    coordinator = _FakeCoordinator(
        hass,
        TrafikinfoData(
            events=[_build_event()],
            last_modified=datetime(2026, 2, 13, 10, 5, tzinfo=UTC),
            last_change_id="change-1",
            sse_url="https://example.com/sse",
        ),
    )
    sensor = TrafikinfoMessageTypeSensor(
        _FakeEntry(),
        coordinator,
        SENSOR_DESCRIPTIONS["Trafikmeddelande"],
    )

    component = EntityComponent(_LOGGER, "sensor", hass)
    await component.async_add_entities([sensor])
    await hass.async_block_till_done()

    state = hass.states.get(sensor.entity_id)
    assert state is not None

    # Live state keeps full payload for dashboards/templates/services.
    assert "events" in state.attributes
    assert isinstance(state.attributes["events"], list)
    assert state.attributes["events"]
    assert "event_key" in state.attributes["events"][0]
    assert "event_signature" in state.attributes["events"][0]

    # Recorder metadata marks events as unrecorded.
    assert state.state_info is not None
    assert "events" in state.state_info["unrecorded_attributes"]

    # Recorder shared attributes do not include heavy events payload.
    event = Event("state_changed", {"new_state": state})
    shared_attrs_bytes = StateAttributes.shared_attrs_bytes_from_event(event, None)
    shared_attrs = json_loads(shared_attrs_bytes)
    assert "events" not in shared_attrs


@pytest.mark.asyncio
async def test_route_geometry_remains_in_state_but_is_unrecorded(hass, freezer) -> None:
    freezer.move_to("2027-01-15T12:00:00+00:00")
    coordinator = _FakeRouteCoordinator(
        hass,
        TravelTimeRouteSnapshot(
            route_id="597",
            version_id="4711",
            name="E6 Tingstadstunneln",
            country_code="SE",
            county_no=14,
            average_functional_road_class=2,
            route_owner=2,
            travel_time_s=1080,
            free_flow_travel_time_s=720,
            expected_free_flow_travel_time_s=780,
            delay_s=360,
            delay_percent=50.0,
            speed_kmh=52.4,
            traffic_status="heavy",
            status_code="heavy",
            measure_time=datetime(2026, 3, 20, 8, 15, tzinfo=UTC),
            modified_time=datetime(2026, 3, 20, 8, 16, tzinfo=UTC),
            geometry_wgs84="LINESTRING (11.9700 57.7000, 11.9800 57.7100)",
            length_m=12500,
            deleted=False,
        ),
    )
    travel_time_sensor = TrafikinfoTravelTimeRouteTravelTimeSensor(
        _FakeRouteEntry(),
        coordinator,
    )
    status_sensor = TrafikinfoTravelTimeRouteStatusSensor(
        _FakeRouteEntry(),
        coordinator,
    )

    component = EntityComponent(_LOGGER, "sensor", hass)
    await component.async_add_entities([travel_time_sensor, status_sensor])
    await hass.async_block_till_done()

    travel_time_state = hass.states.get(travel_time_sensor.entity_id)
    status_state = hass.states.get(status_sensor.entity_id)
    assert travel_time_state is not None
    assert status_state is not None

    assert travel_time_state.attributes["geometry_wgs84"].startswith("LINESTRING")
    assert travel_time_state.state_info is not None
    assert "geometry_wgs84" in travel_time_state.state_info["unrecorded_attributes"]
    assert status_state.state == "heavy"

    event = Event("state_changed", {"new_state": travel_time_state})
    shared_attrs_bytes = StateAttributes.shared_attrs_bytes_from_event(event, None)
    shared_attrs = json_loads(shared_attrs_bytes)
    assert "geometry_wgs84" not in shared_attrs
    assert shared_attrs["free_flow_time_min"] == 12.0


@pytest.mark.asyncio
async def test_traffic_flow_measurements_remain_in_state_but_are_unrecorded(
    hass,
) -> None:
    measurement_time = datetime(2026, 8, 26, 10, 1, tzinfo=UTC)
    measurement = TrafficFlowMeasurement(
        site_id="1001",
        average_vehicle_speed=72.0,
        county_no=14,
        data_quality="good",
        deleted=False,
        measurement_period_s=60,
        measurement_side="northBound",
        measurement_time=measurement_time,
        modified_time=measurement_time,
        region_id=5,
        specific_lane="lane1",
        vehicle_flow_rate=600,
        vehicle_type="anyVehicle",
        geometry_wgs84="POINT (11.97 57.7)",
    )
    coordinator = _FakeTrafficFlowCoordinator(
        hass,
        TrafficFlowSnapshot(
            measurements=[measurement],
            total_flow_rate=600,
            weighted_average_speed=72.0,
            data_quality="good",
            measurement_time=measurement_time,
            data_age_minutes=1.0,
            valid_measurement_count=1,
            total_measurement_count=1,
            last_modified=measurement_time,
            last_change_id="change-1",
        ),
    )
    sensor = TrafikinfoTrafficFlowRateSensor(_FakeEntry(), coordinator)

    component = EntityComponent(_LOGGER, "sensor", hass)
    await component.async_add_entities([sensor])
    await hass.async_block_till_done()

    state = hass.states.get(sensor.entity_id)
    assert state is not None
    assert state.state == "600"
    assert state.attributes["measurements"][0]["site_id"] == "1001"
    assert state.state_info is not None
    assert "measurements" in state.state_info["unrecorded_attributes"]

    event = Event("state_changed", {"new_state": state})
    shared_attrs_bytes = StateAttributes.shared_attrs_bytes_from_event(event, None)
    shared_attrs = json_loads(shared_attrs_bytes)
    assert "measurements" not in shared_attrs
    assert shared_attrs["data_quality"] == "good"
