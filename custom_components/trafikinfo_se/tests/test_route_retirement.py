"""TravelTimeRoute lifecycle across both Swedish deadlines."""

import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from homeassistant.config_entries import ConfigEntryDisabler, ConfigEntryState
from homeassistant.const import STATE_UNAVAILABLE
from homeassistant.helpers import entity_registry as er, issue_registry as ir
from homeassistant.setup import async_setup_component
import pytest

from custom_components.trafikinfo_se import travel_time_route
from custom_components.trafikinfo_se.const import (
    CONF_API_KEY,
    CONF_ENTRY_KIND,
    CONF_ROUTE_ID,
    DOMAIN,
    ENTRY_KIND_INCIDENT,
    ENTRY_KIND_TRAVEL_TIME_ROUTE,
)
from custom_components.trafikinfo_se.coordinator import (
    TrafikinfoCoordinator,
    TrafikinfoData,
)
from custom_components.trafikinfo_se.tests.ha_compat import (
    MockConfigEntry,
    async_fire_time_changed,
)
from custom_components.trafikinfo_se.tests.test_travel_time_route import FULL_ROUTE_XML

FEB = datetime(2027, 1, 31, 23, tzinfo=UTC)
MAY = datetime(2027, 4, 30, 22, tzinfo=UTC)
SECOND = timedelta(seconds=1)


def _entry(hass, version=8, kind=ENTRY_KIND_TRAVEL_TIME_ROUTE):
    data = {CONF_API_KEY: "test-key", CONF_ROUTE_ID: "597"}
    if kind is not None:
        data[CONF_ENTRY_KIND] = kind
    entry = MockConfigEntry(domain=DOMAIN, version=version, title="E6", data=data)
    entry.add_to_hass(hass)
    return entry


def _issue(hass, entry):
    return ir.async_get(hass).async_get_issue(
        DOMAIN, f"travel_time_route_deprecated_{entry.entry_id}"
    )


def _entities(hass, entry):
    return {
        item.unique_id: item.entity_id
        for item in er.async_entries_for_config_entry(
            er.async_get(hass), entry.entry_id
        )
    }


@pytest.fixture
def network(enable_custom_integrations):
    """Use a temporary frontend directory and intercept every route request."""
    with patch.object(
        travel_time_route, "_async_post_xml", return_value=FULL_ROUTE_XML
    ) as post:
        yield post


async def test_reply_crossing_deadline_is_discarded(hass, network):
    """Even a successful late reply must not publish the last reading."""
    entry = _entry(hass)
    with patch("homeassistant.util.dt.utcnow", return_value=FEB - SECOND) as now:

        async def late(*args):
            now.return_value = FEB
            return FULL_ROUTE_XML

        network.side_effect = late
        coordinator = travel_time_route.TravelTimeRouteCoordinator(hass, entry)
        await coordinator.async_refresh()
        assert coordinator.data is None
        await coordinator.async_refresh()
        assert network.await_count == 1
        assert coordinator.update_interval is None


@pytest.mark.parametrize(
    ("instant", "key", "count", "calls"),
    [
        (FEB - SECOND, "deprecated", 3, 1),
        (FEB, "unavailable", 3, 0),
        (FEB + SECOND, "unavailable", 3, 0),
        (MAY - SECOND, "unavailable", 3, 0),
        (MAY, "retired", 0, 0),
        (MAY + SECOND, "retired", 0, 0),
    ],
)
async def test_startup_at_deadlines(hass, network, freezer, instant, key, count, calls):
    """Late upgrades use the correct phase without touching the old endpoint."""
    freezer.move_to(instant)
    await hass.config.async_set_time_zone("America/Los_Angeles")
    assert await async_setup_component(hass, "homeassistant", {})
    entry = _entry(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert _issue(hass, entry).translation_key == f"travel_time_route_{key}"
    assert network.await_count == calls
    assert len(entities := _entities(hass, entry)) == count
    for entity_id in entities.values():
        state = hass.states.get(entity_id)
        if calls:
            assert state.state in ("18.0", "6.0", "heavy")
        else:
            assert state.state == STATE_UNAVAILABLE
            assert not {
                "geometry_wgs84",
                "traffic_status",
                "speed_kmh",
                "delay_min",
            }.intersection(state.attributes)
            await hass.services.async_call(
                "homeassistant",
                "update_entity",
                {"entity_id": entity_id},
                blocking=True,
            )
    if not count:
        assert entry.runtime_data.travel_time_route_coordinator is None
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert _entities(hass, entry) == entities
    assert network.await_count == calls * 2
    await hass.config_entries.async_remove(entry.entry_id)
    assert _issue(hass, entry) is None


@pytest.mark.parametrize("instant", [FEB - SECOND, FEB, MAY])
async def test_route_issue_tracks_renames_after_setup(hass, network, freezer, instant):
    """Keep the same guidance current, including disabled and retired sensors."""
    freezer.move_to(instant)
    entry, other = _entry(hass), _entry(hass)
    registry = er.async_get(hass)
    unique_id = f"{entry.entry_id}_travel_time_route_597_delay"
    registry.async_get_or_create(
        "sensor",
        DOMAIN,
        unique_id,
        config_entry=entry,
        suggested_object_id="my_delay",
        disabled_by=er.RegistryEntryDisabler.USER,
    )
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    initial = _issue(hass, entry)
    other_text = _issue(hass, other).translation_placeholders.copy()
    ir.async_ignore_issue(hass, DOMAIN, initial.issue_id, True)
    requests = network.await_count

    for new_id in ("sensor.commute_delay", "sensor.work_delay"):
        registry.async_update_entity(
            _entities(hass, entry)[unique_id], new_entity_id=new_id
        )
        await hass.async_block_till_done()
        current = _issue(hass, entry)
        assert current.translation_placeholders["delay"] == f" (`{new_id}`)"
        assert current.dismissed_version is not None
        assert current.created == initial.created
        assert current.translation_key == initial.translation_key
        assert _issue(hass, other).translation_placeholders == other_text
        assert network.await_count == requests
    await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert _issue(hass, entry) is None
    assert _issue(hass, other).translation_placeholders == other_text
    await hass.config_entries.async_remove(other.entry_id)


@pytest.mark.parametrize("instant", [FEB - SECOND, FEB, MAY])
async def test_route_issue_tracks_entry_title_after_setup(
    hass, network, freezer, instant
):
    """A title change in Settings must also work after route updates end."""
    freezer.move_to(instant)
    entry = _entry(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    initial = _issue(hass, entry)
    hass.config_entries.async_update_entry(entry, title="Morning commute")
    await hass.async_block_till_done()
    current = _issue(hass, entry)
    assert current.translation_placeholders["entry_title"] == "Morning commute"
    assert current.created == initial.created
    assert current.translation_key == initial.translation_key
    if instant >= FEB:
        network.assert_not_awaited()
    await hass.config_entries.async_remove(entry.entry_id)


async def test_running_installation_across_both_boundaries(hass, network, freezer):
    """No restart or follow-up release is needed to stop the feed."""
    freezer.move_to(FEB - SECOND)
    entries = [_entry(hass) for _ in range(3)]
    assert await hass.config_entries.async_setup(entries[0].entry_id)
    await hass.async_block_till_done()
    assert network.await_count == 3
    assert all(_issue(hass, e).severity is ir.IssueSeverity.WARNING for e in entries)
    await hass.config_entries.async_remove(entries[0].entry_id)
    assert _issue(hass, entries[0]) is None
    ids = [_entities(hass, e) for e in entries[1:]]
    for boundary in (FEB, MAY):
        freezer.move_to(boundary)
        async_fire_time_changed(hass)
        await hass.async_block_till_done()
        assert network.await_count == 3
        assert _issue(hass, entries[0]) is None
        for e, prior_ids in zip(entries[1:], ids, strict=True):
            assert e.state is ConfigEntryState.LOADED
            assert _issue(hass, e).severity is ir.IssueSeverity.ERROR
            coordinator = e.runtime_data.travel_time_route_coordinator
            if boundary == FEB:
                assert _entities(hass, e) == prior_ids
                assert coordinator.update_interval is None
                assert all(
                    hass.states.is_state(id_, STATE_UNAVAILABLE)
                    for id_ in prior_ids.values()
                )
            else:
                assert coordinator is None
                assert _issue(hass, e).translation_key == "travel_time_route_retired"
    for entry in entries[1:]:
        await hass.config_entries.async_remove(entry.entry_id)
        assert _issue(hass, entry) is None


async def test_failed_setup_keeps_notice_and_stops_retrying(hass, network, freezer):
    """A missing first response cannot prevent automatic retirement."""
    freezer.move_to(FEB - SECOND)
    entry = _entry(hass)
    network.side_effect = TimeoutError
    assert not await hass.config_entries.async_setup(entry.entry_id)
    assert entry.state is ConfigEntryState.SETUP_RETRY
    assert _issue(hass, entry).severity is ir.IssueSeverity.WARNING
    freezer.move_to(FEB)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert entry.state is ConfigEntryState.LOADED
    assert _issue(hass, entry).severity is ir.IssueSeverity.ERROR
    assert network.await_count == 1
    assert len(_entities(hass, entry)) == 3
    await hass.config_entries.async_remove(entry.entry_id)


@pytest.mark.parametrize(("version", "kind"), [(6, None), (8, "legacy"), (8, None)])
async def test_old_route_is_never_an_incident(hass, network, freezer, version, kind):
    """Recognize routes both before and after the entry type migration."""
    freezer.move_to(MAY)
    entry = _entry(hass, version=version, kind=kind)
    with patch("custom_components.trafikinfo_se.TrafikinfoCoordinator") as incidents:
        assert await hass.config_entries.async_setup(entry.entry_id)
        assert _issue(hass, entry).translation_key == "travel_time_route_retired"
        assert entry.runtime_data.entry_kind == ENTRY_KIND_TRAVEL_TIME_ROUTE
        assert entry.version == 8
        incidents.assert_not_called()
        network.assert_not_awaited()
        assert _entities(hass, entry) == {}
        await hass.config_entries.async_remove(entry.entry_id)
        assert _issue(hass, entry) is None


async def test_disabled_and_renamed_entities_and_inactive_entry(hass, network, freezer):
    """Retain registry choices and bring a re-enabled entry into its current phase."""
    freezer.move_to(FEB - SECOND)
    entry = _entry(hass)
    registry = er.async_get(hass)
    prefix = f"{entry.entry_id}_travel_time_route_597_"
    for key in ("delay", "travel_time"):
        registry.async_get_or_create(
            "sensor",
            DOMAIN,
            prefix + key,
            config_entry=entry,
            suggested_object_id=f"my_{key}",
            disabled_by=er.RegistryEntryDisabler.USER if key == "delay" else None,
        )
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    original = _entities(hass, entry)
    assert (
        _issue(hass, entry).translation_placeholders["travel_time"]
        == " (`sensor.my_travel_time`)"
    )
    assert hass.states.get("sensor.my_delay") is None
    assert hass.states.get("sensor.my_travel_time").state == "18.0"
    freezer.move_to(FEB)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert _entities(hass, entry) == original
    assert hass.states.get("sensor.my_delay") is None
    assert hass.states.is_state("sensor.my_travel_time", STATE_UNAVAILABLE)
    assert (
        registry.async_get("sensor.my_delay").disabled_by
        is er.RegistryEntryDisabler.USER
    )
    await hass.config_entries.async_set_disabled_by(
        entry.entry_id, ConfigEntryDisabler.USER
    )
    freezer.move_to(MAY)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert entry.state is ConfigEntryState.NOT_LOADED
    await hass.config_entries.async_set_disabled_by(entry.entry_id, None)
    await hass.async_block_till_done()
    assert _issue(hass, entry).translation_key == "travel_time_route_retired"
    assert entry.runtime_data.travel_time_route_coordinator is None
    assert network.await_count == 1
    await hass.config_entries.async_remove(entry.entry_id)


@pytest.mark.parametrize(
    "reply",
    [
        FULL_ROUTE_XML,
        TimeoutError(),
        travel_time_route.TrafikinfoAuthenticationError("HTTP 401"),
    ],
)
async def test_inflight_first_refresh_at_cutoff(hass, network, freezer, reply):
    """The timer must work before entry.runtime_data is available."""
    freezer.move_to(FEB - SECOND)
    entry = _entry(hass)
    started, release = asyncio.Event(), asyncio.Event()

    async def delayed(*args):
        started.set()
        await release.wait()
        if isinstance(reply, Exception):
            raise reply
        return reply

    network.side_effect = delayed
    setup = hass.async_create_task(hass.config_entries.async_setup(entry.entry_id))
    await asyncio.wait_for(started.wait(), timeout=3)
    assert _issue(hass, entry).severity is ir.IssueSeverity.WARNING
    freezer.move_to(FEB)
    async_fire_time_changed(hass)
    release.set()
    assert await setup
    await hass.async_block_till_done()
    assert entry.state is ConfigEntryState.LOADED
    assert _issue(hass, entry).translation_key == "travel_time_route_unavailable"
    assert len(entities := _entities(hass, entry)) == 3
    assert all(hass.states.is_state(e, STATE_UNAVAILABLE) for e in entities.values())
    assert not hass.config_entries.flow.async_progress_by_handler(DOMAIN)
    assert network.await_count == 1
    await hass.config_entries.async_remove(entry.entry_id)


async def test_invalid_key_before_cutoff_preserves_deprecation(hass, network, freezer):
    """An existing reauthentication request must not outlive the feed."""
    freezer.move_to(FEB - SECOND)
    entry = _entry(hass)
    network.side_effect = travel_time_route.TrafikinfoAuthenticationError("HTTP 401")
    assert not await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert _issue(hass, entry).severity is ir.IssueSeverity.WARNING
    assert hass.config_entries.flow.async_progress_by_handler(DOMAIN)
    freezer.move_to(FEB)
    async_fire_time_changed(hass)
    await hass.async_block_till_done()
    assert not hass.config_entries.flow.async_progress_by_handler(DOMAIN)
    assert network.await_count == 1
    assert _issue(hass, entry).translation_key == "travel_time_route_unavailable"
    assert entry.state is ConfigEntryState.LOADED
    await hass.config_entries.async_remove(entry.entry_id)


@pytest.mark.parametrize("with_route", [False, True])
async def test_other_entries_survive_retirement(hass, network, freezer, with_route):
    """Foreign entry types keep polling even when legacy fields are present."""
    freezer.move_to(FEB - SECOND)
    incident = _entry(hass, kind=ENTRY_KIND_INCIDENT)
    if with_route:
        route = _entry(hass)
    with patch.object(
        TrafikinfoCoordinator,
        "_async_update_data",
        return_value=TrafikinfoData([], None, None, None),
    ) as get_incidents:
        assert await hass.config_entries.async_setup(incident.entry_id)
        await hass.async_block_till_done()
        assert _issue(hass, incident) is None
        original = incident.runtime_data.coordinator
        assert original is not None
        assert (sensor_ids := _entities(hass, incident))
        for day in (FEB, MAY):
            freezer.move_to(day)
            async_fire_time_changed(hass)
            await hass.async_block_till_done()
            if with_route and day == FEB:
                await hass.config_entries.async_remove(route.entry_id)
            assert incident.runtime_data.coordinator is original
            assert _entities(hass, incident) == sensor_ids
            old_calls = get_incidents.await_count
            await original.async_refresh()
            assert get_incidents.await_count == old_calls + 1
            assert network.await_count == int(with_route)
            assert not any(key[0] == DOMAIN for key in ir.async_get(hass).issues)
        await hass.config_entries.async_remove(incident.entry_id)


async def test_empty_response_and_renamed_entry(hass, network, freezer):
    """Empty results still allow manual cleanup and keep the same warning."""
    freezer.move_to(FEB - SECOND)
    entry = _entry(hass)
    network.return_value = "<RESPONSE><RESULT /></RESPONSE>"
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    before = _issue(hass, entry)
    assert before.translation_key == "travel_time_route_deprecated"
    assert len(entities := _entities(hass, entry)) == 3
    assert all(hass.states.is_state(id_, "unknown") for id_ in entities.values())
    hass.config_entries.async_update_entry(entry, title="Evening trip")
    await hass.async_block_till_done()
    after = _issue(hass, entry)
    assert after.created == before.created
    assert after.translation_placeholders["entry_title"] == "Evening trip"
    assert _entities(hass, entry) == entities
    await hass.config_entries.async_remove(entry.entry_id)
