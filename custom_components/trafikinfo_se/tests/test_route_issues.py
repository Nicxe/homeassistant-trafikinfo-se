"""Verify the travel time notice with Home Assistant's actual registries."""

import json
from pathlib import Path
from unittest.mock import patch

from homeassistant.const import MAJOR_VERSION, MINOR_VERSION
from homeassistant.helpers import entity_registry as er, issue_registry as ir

from custom_components.trafikinfo_se import route_issues
from custom_components.trafikinfo_se.const import (
    CONF_API_KEY,
    CONF_ENTRY_KIND,
    CONF_ROUTE_ID,
    CONF_ROUTE_NAME,
    DOMAIN,
    ENTRY_KIND_TRAVEL_TIME_ROUTE,
)
from custom_components.trafikinfo_se.route_retirement import RoutePhase
from custom_components.trafikinfo_se.tests.ha_compat import MockConfigEntry


def _route(hass, route_id="597", name="E6 Norr"):
    entry = MockConfigEntry(
        domain=DOMAIN,
        version=8,
        title="Min rutt",
        data={
            CONF_API_KEY: "not-for-repairs",
            CONF_ENTRY_KIND: ENTRY_KIND_TRAVEL_TIME_ROUTE,
            CONF_ROUTE_ID: route_id,
            CONF_ROUTE_NAME: name,
        },
    )
    entry.add_to_hass(hass)
    return entry


async def test_issue_follows_entry_through_rename_and_retirement(hass):
    """Keep ignored status and never let similar routes overwrite each other."""
    registry = ir.async_get(hass)
    first, second, third = _route(hass), _route(hass), _route(hass, "598", "E6 Syd")
    for entry in (first, second, third):
        route_issues.async_update_route_issue(hass, entry, RoutePhase.WARNING)
    issue_id = f"travel_time_route_deprecated_{first.entry_id}"
    issue = registry.async_get_issue(DOMAIN, issue_id)
    assert issue.severity == ir.IssueSeverity.WARNING
    assert issue.translation_key == "travel_time_route_deprecated"
    assert issue.is_fixable is False
    assert issue.is_persistent is False
    assert issue.breaks_in_ha_version is None
    if (MAJOR_VERSION, MINOR_VERSION) >= (2026, 11):
        assert issue.config_entry_id == first.entry_id
    assert issue.learn_more_url == (
        "https://github.com/Nicxe/homeassistant-trafikinfo-se/"
        "blob/main/MIGRATION.md#removing-travel-time-routes"
    )
    assert "E6 Norr" in issue.translation_placeholders["entry_title"]
    for key in ("travel_time", "delay", "traffic_status"):
        assert issue.translation_placeholders[key] == ""
    assert "not-for-repairs" not in str(issue.translation_placeholders)
    ir.async_ignore_issue(hass, DOMAIN, issue_id, True)
    hass.config_entries.async_update_entry(first, title="Norr & söder (E6)")
    for phase, key in (
        (RoutePhase.UNAVAILABLE, "travel_time_route_unavailable"),
        (RoutePhase.RETIRED, "travel_time_route_retired"),
    ):
        route_issues.async_update_route_issue(hass, first, phase)
        updated = registry.async_get_issue(DOMAIN, issue_id)
        assert updated.created == issue.created
        assert updated.dismissed_version is not None
        assert updated.severity == ir.IssueSeverity.ERROR
        assert updated.translation_key == key
        assert "Norr & söder (E6)" in updated.translation_placeholders["entry_title"]
        if (MAJOR_VERSION, MINOR_VERSION) >= (2026, 11):
            assert updated.config_entry_id == first.entry_id

    for entry, remaining in ((first, 2), (second, 1), (third, 0)):
        route_issues.async_delete_route_issue(hass, entry)
        assert (
            registry.async_get_issue(
                DOMAIN, f"travel_time_route_deprecated_{entry.entry_id}"
            )
            is None
        )
        assert sum(domain == DOMAIN for domain, _ in registry.issues) == remaining


async def test_older_core_omits_unsupported_keyword_and_cleans_up(hass):
    """An old release rejects even config_entry_id=None."""
    entry = _route(hass)
    with (
        patch.object(route_issues, "_SUPPORTS_CONFIG_ENTRY_ID", False),
        patch.object(ir, "async_create_issue", wraps=ir.async_create_issue) as create,
    ):
        route_issues.async_update_route_issue(hass, entry, RoutePhase.RETIRED)
        assert "config_entry_id" not in create.call_args.kwargs
        registry = ir.async_get(hass)
        issue_id = f"travel_time_route_deprecated_{entry.entry_id}"
        assert registry.async_get_issue(DOMAIN, issue_id) is not None
        route_issues.async_delete_route_issue(hass, entry)
        assert registry.async_get_issue(DOMAIN, issue_id) is None


async def test_translations_use_current_ids_and_localized_fallbacks(hass):
    """A missing sensor must never be shown with a guessed ID or untranslated name."""
    entry = _route(hass)
    entities = er.async_get(hass)
    for key in ("travel_time", "traffic_status"):
        entities.async_get_or_create(
            "sensor",
            DOMAIN,
            f"{entry.entry_id}_travel_time_route_597_{key}",
            config_entry=entry,
            suggested_object_id=f"my_{key}",
            disabled_by=er.RegistryEntryDisabler.USER
            if key == "traffic_status"
            else None,
        )
    entities.async_update_entity(
        "sensor.my_travel_time", new_entity_id="sensor.commute"
    )
    root = Path(__file__).resolve().parents[1]
    strings = json.loads((root / "strings.json").read_text())["issues"]
    en = json.loads((root / "translations/en.json").read_text())["issues"]
    sv = json.loads((root / "translations/sv.json").read_text())["issues"]
    assert strings == en
    assert en.keys() == sv.keys()
    for phase in RoutePhase:
        route_issues.async_update_route_issue(hass, entry, phase)
        issue = ir.async_get(hass).async_get_issue(
            DOMAIN, f"travel_time_route_deprecated_{entry.entry_id}"
        )
        for language, fallback in ((en, "Delay"), (sv, "Försening")):
            message = language[issue.translation_key]
            title = message["title"].format(**issue.translation_placeholders)
            assert entry.title in title
            body = message["description"].format(**issue.translation_placeholders)
            assert "sensor.commute" in body
            assert "sensor.my_traffic_status" in body
            assert "sensor.my_travel_time" not in body
            assert body.count("sensor.") == 2
            assert fallback in body
            assert entry.title in body
            if phase == RoutePhase.RETIRED:
                assert "custom:trafikinfo-se-route-card" in body
            else:
                assert "2027" in title + body
