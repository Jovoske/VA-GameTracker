"""SPYPOINT's camera list, read from what real cameras send (no fix, NaN, text numbers)."""
from __future__ import annotations

import pytest


def _client_listing(monkeypatch, cameras):
    from app.ingestion import spypoint as sp

    client = sp.SpypointClient("a@example.com", "pw")

    class Resp:
        status_code = 200
        text = ""

        @staticmethod
        def json():
            return cameras

    monkeypatch.setattr(client, "_request", lambda *a, **k: Resp)
    return client


def test_a_camera_with_no_position_fix_or_nan_numbers_is_listed(monkeypatch):
    """"" and "N/A" for a position, NaN for a battery or signal: a ValueError that
    stopped the whole login ("SPYPOINT answered in a way the app can't read")."""
    odd = [
        {"id": "1", "config": {"name": "No fix"},
         "coordinates": [{"latitude": "", "longitude": ""}], "status": {}},
        {"id": "2", "config": {"name": "Text"},
         "coordinates": [{"position": ["N/A", "N/A"]}],
         "status": {"batteryPercentage": float("nan"), "signal": float("nan")}},
        {"id": "4", "config": {"name": "Placeholder"},  # as a real MP3 sends it
         "coordinates": [{"latitude": "N0 0.000000", "longitude": "E0 0.000000"}], "status": {}},
        {"id": "3", "config": {"name": "Good"},
         "coordinates": [{"latitude": "57.5", "longitude": 14}], "status": {}},
    ]
    cams = _client_listing(monkeypatch, odd).list_cameras()
    assert [c.name for c in cams] == ["No fix", "Text", "Placeholder", "Good"]
    assert (cams[2].lat, cams[2].lng) == (None, None)
    assert (cams[0].lat, cams[0].lng) == (None, None)
    assert (cams[1].lat, cams[1].battery_pct, cams[1].signal_pct) == (None, None, None)
    assert (cams[3].lat, cams[3].lng) == (57.5, 14.0)


def test_one_camera_that_cannot_be_read_is_left_out_not_the_whole_list(monkeypatch):
    cams = _client_listing(monkeypatch, [
        {"id": "1", "config": "not a dict", "status": []},
        {"id": "2", "config": {"name": "Fine"}, "status": {}},
    ]).list_cameras()
    assert [c.name for c in cams] == ["Fine"]


def test_a_list_none_of_whose_cameras_can_be_read_says_what_failed(monkeypatch):
    from app.ingestion.spypoint import SpypointFormatError

    with pytest.raises(SpypointFormatError, match=r"AttributeError"):
        _client_listing(monkeypatch, [{"id": "1", "config": "x", "status": []}]).list_cameras()
