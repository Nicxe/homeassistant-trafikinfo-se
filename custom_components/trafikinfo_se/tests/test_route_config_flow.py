"""Travel time route setup closes before the last live update."""

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from homeassistant import config_entries
from homeassistant.const import CONF_NAME
from homeassistant.data_entry_flow import FlowResultType, InvalidData
import pytest

from custom_components.trafikinfo_se import config_flow, travel_time_route
from custom_components.trafikinfo_se.const import (
    CONF_API_KEY,
    CONF_ENTRY_KIND,
    CONF_FILTER_MODE,
    CONF_ROUTE_ID,
    DOMAIN,
    ENTRY_KIND_INCIDENT,
    ENTRY_KIND_ROAD_CONDITION,
    ENTRY_KIND_TRAFFIC_FLOW,
    ENTRY_KIND_TRAVEL_TIME_ROUTE,
    FILTER_MODE_COORDINATE,
)
from custom_components.trafikinfo_se.tests.ha_compat import MockConfigEntry

pytestmark = [
    pytest.mark.usefixtures("enable_custom_integrations"),
    pytest.mark.freeze_time("2027-01-31 22:59:59+00:00"),
]

STOP = "2027-01-31 23:00:00+00:00"


@pytest.fixture
def route(hass):
    """Set up a route already configured by an earlier release."""
    entry = MockConfigEntry(
        domain=DOMAIN,
        version=8,
        title="My route",
        data={
            CONF_API_KEY: "route-key",
            CONF_ENTRY_KIND: ENTRY_KIND_TRAVEL_TIME_ROUTE,
            CONF_ROUTE_ID: "597",
        },
    )
    entry.add_to_hass(hass)
    return entry


async def test_new_flow_drops_only_the_route_choice(hass, route):
    """The setup selector must reject even a hand-submitted route choice."""
    manager = hass.config_entries.flow
    result = await manager.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["step_id"] == "entry_kind"
    with pytest.raises(InvalidData):
        await manager.async_configure(
            result["flow_id"], {CONF_ENTRY_KIND: ENTRY_KIND_TRAVEL_TIME_ROUTE}
        )
    for kind in (
        ENTRY_KIND_INCIDENT,
        ENTRY_KIND_ROAD_CONDITION,
        ENTRY_KIND_TRAFFIC_FLOW,
    ):
        assert result["data_schema"]({CONF_ENTRY_KIND: kind}) == {CONF_ENTRY_KIND: kind}
    assert hass.config_entries.async_entries(DOMAIN) == [route]


@pytest.mark.parametrize("kind", [ENTRY_KIND_TRAVEL_TIME_ROUTE, "unknown", None])
async def test_no_reconfiguration_of_existing_route(hass, route, kind):
    """Explicit and legacy routes must never fall back to incident settings."""
    data = dict(route.data)
    if kind is None:
        del data[CONF_ENTRY_KIND]
    else:
        data[CONF_ENTRY_KIND] = kind
    hass.config_entries.async_update_entry(route, data=data)
    result = await hass.config_entries.flow.async_init(
        DOMAIN,
        context={
            "source": config_entries.SOURCE_RECONFIGURE,
            "entry_id": route.entry_id,
        },
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "route_setup_closed"
    assert route.data == data


@pytest.mark.parametrize(
    "step",
    [
        "entry_kind",
        "travel_time_route_scope",
        "travel_time_route",
        "reconfigure_travel_time_route_scope",
        "reconfigure_travel_time_route",
        "reload_notice",
    ],
)
async def test_old_flow_steps_cannot_replace_or_create_routes(
    hass, route, entity_registry, step
):
    """Exercise stale steps unreachable via January's new selector."""
    original_data = dict(route.data)
    sensor = entity_registry.async_get_or_create(
        "sensor",
        DOMAIN,
        f"{route.entry_id}_travel_time_route_597_travel_time",
        config_entry=route,
    )
    flow = config_flow.TrafikinfoSEConfigFlow()
    flow.hass = hass
    flow._api_key = "test-key"
    flow._reconfigure_entry = route
    flow._route_catalog = [
        SimpleNamespace(route_id="812", name="New route", county_no=14)
    ]
    flow._pending_entry_data = {**original_data, CONF_ROUTE_ID: "812"}
    flow._pending_entry_title = "New route"
    with (
        patch.object(
            travel_time_route, "_async_post_xml", return_value="<RESPONSE/>"
        ) as post,
        patch.object(hass.config_entries, "async_reload") as reload,
    ):
        result = await getattr(flow, f"async_step_{step}")(
            {CONF_ENTRY_KIND: ENTRY_KIND_TRAVEL_TIME_ROUTE, CONF_ROUTE_ID: "812"}
        )
        post.assert_not_awaited()
        reload.assert_not_called()
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "route_setup_closed"
    assert route.data == original_data
    assert entity_registry.async_get(sensor.entity_id) == sensor
    assert hass.config_entries.async_entries(DOMAIN) == [route]


async def test_route_options_rename_only_until_cutoff(hass, route, freezer):
    """A name change is safe, but a pending rename must stop at midnight."""
    manager = hass.config_entries.options
    original_data = dict(route.data)
    result = await manager.async_init(route.entry_id)
    assert result["step_id"] == "route"
    assert result["data_schema"]({}) == {CONF_NAME: route.title}
    result = await manager.async_configure(result["flow_id"], {CONF_NAME: "Commute"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert route.title == "Commute"
    assert route.data == original_data

    result = await manager.async_init(route.entry_id)
    freezer.move_to(STOP)
    result = await manager.async_configure(result["flow_id"], {CONF_NAME: "Too late"})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "route_updates_ended"
    assert route.title == "Commute"


@pytest.mark.parametrize("instant", [STOP, "2027-04-30 22:00:00+00:00"])
async def test_inactive_route_only_offers_removal_help(hass, route, freezer, instant):
    """Inactive routes need neither configuration nor a replacement key."""
    freezer.move_to(instant)
    manager = hass.config_entries.flow
    for source in (config_entries.SOURCE_RECONFIGURE, config_entries.SOURCE_REAUTH):
        result = await manager.async_init(
            DOMAIN,
            context={"source": source, "entry_id": route.entry_id},
            data=route.data if source == config_entries.SOURCE_REAUTH else None,
        )
        assert result["type"] is FlowResultType.ABORT
        assert result["reason"] == "route_updates_ended"
    result = await hass.config_entries.options.async_init(route.entry_id)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "route_updates_ended"
    result = await manager.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["step_id"] == "user"


@pytest.mark.parametrize("pending_request", [False, True])
async def test_reauth_does_not_change_key_after_cutoff(
    hass, route, freezer, pending_request
):
    """Both an open form and a late response must preserve the previous key."""
    manager = hass.config_entries.flow
    result = await manager.async_init(
        DOMAIN,
        context={"source": config_entries.SOURCE_REAUTH, "entry_id": route.entry_id},
        data=route.data,
    )
    assert result["step_id"] == "reauth_confirm"

    async def accept_key(*args):
        freezer.move_to(STOP)
        return config_flow._TestResult(ok=True)

    if not pending_request:
        freezer.move_to(STOP)
    with (
        patch.object(
            config_flow, "_async_test_api_key", side_effect=accept_key
        ) as check,
        patch.object(hass.config_entries, "async_reload") as reload,
    ):
        result = await manager.async_configure(
            result["flow_id"], {CONF_API_KEY: "new-key"}
        )
        assert check.await_count == int(pending_request)
        reload.assert_not_called()
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "route_updates_ended"
    assert route.data[CONF_API_KEY] == "route-key"


async def test_new_entry_uses_active_key_and_skips_retired_route(hass, route, freezer):
    """The first entry can be a retired route with a stale key."""
    freezer.move_to(STOP)
    active = MockConfigEntry(
        domain=DOMAIN,
        version=8,
        data={CONF_ENTRY_KIND: ENTRY_KIND_INCIDENT, CONF_API_KEY: "active-key"},
    )
    active.add_to_hass(hass)
    manager = hass.config_entries.flow
    result = await manager.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["step_id"] == "entry_kind"
    flow_id = result["flow_id"]
    result = await manager.async_configure(
        flow_id, {CONF_ENTRY_KIND: ENTRY_KIND_ROAD_CONDITION}
    )
    assert result["step_id"] == "filter_mode"
    result = await manager.async_configure(
        flow_id, {CONF_FILTER_MODE: FILTER_MODE_COORDINATE}
    )
    assert result["step_id"] == "configure_coordinate"
    result = await manager.async_configure(flow_id, {})
    assert result["step_id"] == "reload_notice"
    with (
        patch("custom_components.trafikinfo_se.async_setup", return_value=True),
        patch("custom_components.trafikinfo_se.async_setup_entry", return_value=True),
    ):
        result = await manager.async_configure(flow_id, {})
        await hass.async_block_till_done()
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["result"].data[CONF_API_KEY] == "active-key"
    assert result["result"].data[CONF_ENTRY_KIND] == ENTRY_KIND_ROAD_CONDITION
    assert route.data[CONF_API_KEY] == "route-key"


def test_route_flow_texts():
    """Both the config and options flow must show translated instructions."""
    root = Path(__file__).resolve().parents[1]
    for name in ("strings.json", "translations/en.json", "translations/sv.json"):
        strings = json.loads((root / name).read_text())
        config = strings["config"]
        options = strings["options"]
        assert not any("travel_time_route" in key for key in config["step"])
        assert "2027" in config["abort"]["route_setup_closed"]
        assert "2027" in options["step"]["route"]["description"]
        assert (
            config["abort"]["route_updates_ended"]
            == options["abort"]["route_updates_ended"]
        )
