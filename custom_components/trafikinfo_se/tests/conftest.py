"""Isolate files installed during config entry setup."""

import pytest


@pytest.fixture
def hass_config_dir(tmp_path) -> str:
    """Keep bundled cards out of the checkout and HAdev's dashboard directory."""
    return str(tmp_path)
