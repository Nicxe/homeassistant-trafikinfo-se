"""Manage the manual Repairs notice for each existing travel time route."""

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import MAJOR_VERSION, MINOR_VERSION
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.helpers import entity_registry as er, issue_registry as ir

from .const import CONF_ROUTE_ID, CONF_ROUTE_NAME, DOMAIN
from .route_retirement import RoutePhase, get_route_phase

_SUPPORTS_CONFIG_ENTRY_ID = (MAJOR_VERSION, MINOR_VERSION) >= (2026, 11)
_GUIDE_URL = (
    "https://github.com/Nicxe/homeassistant-trafikinfo-se/"
    "blob/main/MIGRATION.md#removing-travel-time-routes"
)
_TRANSLATION_KEYS = {
    RoutePhase.WARNING: "travel_time_route_deprecated",
    RoutePhase.UNAVAILABLE: "travel_time_route_unavailable",
    RoutePhase.RETIRED: "travel_time_route_retired",
}


def _issue_id(entry: ConfigEntry) -> str:
    """Keep the same issue and its dismissal across phases and renames."""
    return f"travel_time_route_deprecated_{entry.entry_id}"


@callback
def async_setup_route_issue(
    hass: HomeAssistant, entry: ConfigEntry, phase: RoutePhase
) -> None:
    """Keep the removal instructions in sync with this route's registry names."""
    async_update_route_issue(hass, entry, phase)
    registry = er.async_get(hass)

    @callback
    def renamed(data: er.EventEntityRegistryUpdatedData) -> bool:
        if "old_entity_id" not in data:
            return False
        sensor = registry.async_get(data["entity_id"])
        return sensor is not None and sensor.config_entry_id == entry.entry_id

    @callback
    def refresh(_event: Event[er.EventEntityRegistryUpdatedData]) -> None:
        async_update_route_issue(hass, entry, get_route_phase())

    entry.async_on_unload(
        hass.bus.async_listen(
            er.EVENT_ENTITY_REGISTRY_UPDATED, refresh, event_filter=renamed
        )
    )

    # Active routes already reload on entry changes to update their device.
    if phase is RoutePhase.WARNING:
        return

    async def entry_updated(hass: HomeAssistant, updated: ConfigEntry) -> None:
        async_update_route_issue(hass, updated, get_route_phase())

    entry.async_on_unload(entry.add_update_listener(entry_updated))


@callback
def async_update_route_issue(
    hass: HomeAssistant, entry: ConfigEntry, phase: RoutePhase
) -> None:
    """Create or refresh guidance without looking up the route over the network."""
    route_id = str(entry.data.get(CONF_ROUTE_ID) or "").strip()
    route_name = str(entry.data.get(CONF_ROUTE_NAME) or "").strip()
    title = entry.title.strip() or route_name or route_id
    if route_name and route_name != title:
        title = f"{title} ({route_name})"

    placeholders = {"entry_title": title}
    registry = er.async_get(hass)
    for key in ("travel_time", "delay", "traffic_status"):
        unique_id = f"{entry.entry_id}_travel_time_route_{route_id}_{key}"
        entity_id = registry.async_get_entity_id("sensor", DOMAIN, unique_id)
        # Each client translates the sensor name even if its ID is not yet known.
        placeholders[key] = f" (`{entity_id}`)" if entity_id else ""

    ir.async_create_issue(
        hass,
        DOMAIN,
        _issue_id(entry),
        is_fixable=False,
        severity=(
            ir.IssueSeverity.WARNING
            if phase == RoutePhase.WARNING
            else ir.IssueSeverity.ERROR
        ),
        translation_key=_TRANSLATION_KEYS[phase],
        translation_placeholders=placeholders,
        learn_more_url=_GUIDE_URL,
        **({"config_entry_id": entry.entry_id} if _SUPPORTS_CONFIG_ENTRY_ID else {}),
    )


@callback
def async_delete_route_issue(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Remove only this entry's notice, including unlinked issues on older Core."""
    ir.async_delete_issue(hass, DOMAIN, _issue_id(entry))
