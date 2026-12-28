from __future__ import annotations

from pathlib import Path

from homeassistant.util.yaml.loader import load_yaml_dict

BLUEPRINTS = Path(__file__).resolve().parents[3] / "blueprints"
BLUEPRINT_PATH = BLUEPRINTS / "trafikinfo_se_notis_olycka_hinder.yaml"
if not BLUEPRINT_PATH.is_file():
    BLUEPRINT_PATH = BLUEPRINTS / "automation" / "homeassistant" / BLUEPRINT_PATH.name


def test_blueprint_keeps_legacy_notify_services_supported() -> None:
    blueprint = BLUEPRINT_PATH.read_text(encoding="utf-8")

    assert "notify_service_targets" in blueprint
    assert 'service: "{{ repeat.item }}"' in blueprint
    assert "has_service(parts[0], parts[1])" in blueprint


def test_blueprint_supports_notify_entities_via_notify_send_message() -> None:
    blueprint = BLUEPRINT_PATH.read_text(encoding="utf-8")

    assert "notify_entity_targets" in blueprint
    assert "notify.telegram_bot_chat" in blueprint
    assert "service: notify.send_message" in blueprint
    assert 'entity_id: "{{ repeat.item }}"' in blueprint


def test_blueprint_supports_dashboard_navigation_for_companion_apps() -> None:
    blueprint = load_yaml_dict(BLUEPRINT_PATH)

    dashboard_input = blueprint["blueprint"]["input"]["dashboard_path"]
    assert dashboard_input["default"] == ""

    service_action = blueprint["action"][0]["repeat"]["sequence"][0]
    condition = service_action["if"][0]
    assert "repeat.item.startswith('notify.mobile_app_')" in condition

    mobile_payload = service_action["then"][0]["data"]
    expected_path_template = "{{ notification_dashboard_path }}"
    assert mobile_payload["data"] == {
        "url": expected_path_template,
        "clickAction": expected_path_template,
    }

    default_payload = service_action["else"][0]["data"]
    assert "data" not in default_payload


def test_blueprint_supports_ios_dynamic_incident_maps() -> None:
    blueprint = load_yaml_dict(BLUEPRINT_PATH)

    ios_input = blueprint["blueprint"]["input"]["notify_ios_devices"]
    assert ios_input["default"] == []
    assert ios_input["selector"]["device"] == {
        "multiple": True,
        "integration": "mobile_app",
    }

    variables = blueprint["variables"]
    assert blueprint["blueprint"]["input"]["ios_map_zoom"]["default"] == "0.03"
    assert "ios_map_zoom_input" in variables["ios_map_delta"]
    assert "default('0.03', true)" in variables["ios_map_delta"]
    assert "notify_ios_service_targets" in variables
    assert "incident.latitude" in variables["incident_latitude"]
    assert "incident.longitude" in variables["incident_longitude"]
    assert blueprint["blueprint"]["input"]["ios_map_zoom"]["default"] == "0.03"
    assert "ios_map_zoom_input" in variables["ios_map_delta"]
    assert "default('0.03', true)" in variables["ios_map_delta"]
    assert "notify_ios_service_targets" in variables["notify_target_count"]
    assert "service not in" in variables["notify_service_targets"]

    ios_action = blueprint["action"][1]["repeat"]
    assert ios_action["for_each"] == "{{ notify_ios_service_targets }}"

    choices = ios_action["sequence"][0]["choose"]
    map_and_link_payload = choices[0]["sequence"][0]["data"]["data"]
    assert map_and_link_payload["url"] == "{{ notification_dashboard_path }}"
    assert map_and_link_payload["action_data"] == {
        "latitude": "{{ incident_latitude }}",
        "longitude": "{{ incident_longitude }}",
        "latitude_delta": "{{ ios_map_delta }}",
        "longitude_delta": "{{ ios_map_delta }}",
    }

    map_only_payload = choices[1]["sequence"][0]["data"]["data"]
    assert "url" not in map_only_payload
    assert map_only_payload["action_data"] == map_and_link_payload["action_data"]

    link_only_payload = choices[2]["sequence"][0]["data"]["data"]
    assert link_only_payload == {"url": "{{ notification_dashboard_path }}"}

    fallback_payload = ios_action["sequence"][0]["default"][0]["data"]
    assert "data" not in fallback_payload
