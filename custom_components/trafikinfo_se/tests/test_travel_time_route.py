from __future__ import annotations

import pytest

from custom_components.trafikinfo_se import travel_time_route
from custom_components.trafikinfo_se.const import CONF_API_KEY, CONF_ROUTE_ID, DOMAIN
from custom_components.trafikinfo_se.tests.ha_compat import MockConfigEntry

FULL_ROUTE_XML = """<?xml version="1.0" encoding="utf-8"?>
<RESPONSE>
  <RESULT>
    <TravelTimeRoute>
      <Id>597</Id>
      <VersionId>4711</VersionId>
      <AverageFunctionalRoadClass>2</AverageFunctionalRoadClass>
      <CountryCode>SE</CountryCode>
      <CountyNo>14</CountyNo>
      <ExpectedFreeFlowTravelTime>780</ExpectedFreeFlowTravelTime>
      <FreeFlowTravelTime>720</FreeFlowTravelTime>
      <Length>12500</Length>
      <MeasureTime>2026-03-20T08:15:00+01:00</MeasureTime>
      <Name>E6 Tingstadstunneln</Name>
      <RouteOwner>2</RouteOwner>
      <Speed>52.4</Speed>
      <TrafficStatus>heavy</TrafficStatus>
      <TravelTime>1080</TravelTime>
      <Geometry>
        <WGS84>LINESTRING (11.9700 57.7000, 11.9800 57.7100)</WGS84>
      </Geometry>
      <ModifiedTime>2026-03-20T08:16:00+01:00</ModifiedTime>
      <Deleted>false</Deleted>
    </TravelTimeRoute>
  </RESULT>
</RESPONSE>
"""

PARTIAL_ROUTE_XML = """<?xml version="1.0" encoding="utf-8"?>
<RESPONSE>
  <RESULT>
    <TravelTimeRoute>
      <Id>812</Id>
      <Name>Essingeleden södergående</Name>
      <CountyNo>1</CountyNo>
      <FreeFlowTravelTime>300</FreeFlowTravelTime>
      <TravelTime>360</TravelTime>
      <TrafficStatus>slow_moving</TrafficStatus>
      <Deleted>false</Deleted>
    </TravelTimeRoute>
  </RESULT>
</RESPONSE>
"""


def test_parse_route_response_with_full_payload() -> None:
    snapshot = travel_time_route.parse_route_response(FULL_ROUTE_XML)

    assert snapshot is not None
    assert snapshot.route_id == "597"
    assert snapshot.name == "E6 Tingstadstunneln"
    assert snapshot.county_no == 14
    assert snapshot.travel_time_s == 1080
    assert snapshot.free_flow_travel_time_s == 720
    assert snapshot.expected_free_flow_travel_time_s == 780
    assert snapshot.delay_s == 360
    assert snapshot.delay_percent == pytest.approx(50.0)
    assert snapshot.speed_kmh == pytest.approx(52.4)
    assert snapshot.traffic_status == "heavy"
    assert snapshot.geometry_wgs84 == "LINESTRING (11.9700 57.7000, 11.9800 57.7100)"


def test_parse_route_response_with_optional_fields_missing() -> None:
    snapshot = travel_time_route.parse_route_response(PARTIAL_ROUTE_XML)

    assert snapshot is not None
    assert snapshot.route_id == "812"
    assert snapshot.expected_free_flow_travel_time_s is None
    assert snapshot.delay_s == pytest.approx(60.0)
    assert snapshot.delay_percent == pytest.approx(20.0)
    assert snapshot.traffic_status == "slow_moving"
    assert snapshot.geometry_wgs84 is None


@pytest.mark.asyncio
async def test_route_coordinator_fetches_selected_route(
    hass, monkeypatch, freezer
) -> None:
    freezer.move_to("2027-01-15T12:00:00+00:00")

    async def _fake_post_xml(_hass, payload: str) -> str:
        assert '<EQ name="Id" value="597" />' in payload
        return FULL_ROUTE_XML

    monkeypatch.setattr(travel_time_route, "_async_post_xml", _fake_post_xml)

    entry = MockConfigEntry(
        domain=DOMAIN, data={CONF_API_KEY: "test-key", CONF_ROUTE_ID: "597"}
    )
    entry.add_to_hass(hass)
    coordinator = travel_time_route.TravelTimeRouteCoordinator(hass, entry)
    await coordinator.async_refresh()

    assert coordinator.last_update_success is True
    assert coordinator.data is not None
    assert coordinator.data.route_id == "597"
    assert coordinator.data.delay_s == pytest.approx(360.0)
