"""Körpermaße im Profil und die Kopplung Handy–Laptop für die zweite Kamera."""
import os
import tempfile

os.environ["DATABASE_URL"] = f"sqlite:///{tempfile.mkdtemp()}/test.db"
os.environ["WEATHER_ENABLED"] = "false"

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402
from app.routers import fitlink  # noqa: E402


def _login(c, email):
    c.post("/api/auth/register", json={"email": email, "password": "geheim1234"})
    r = c.post("/api/auth/login", json={"email": email, "password": "geheim1234"}).json()
    return {"Authorization": f"Bearer {r['access_token']}"}, r["access_token"]


# ---------- Körpermaße ----------

def test_body_measurements_round_trip():
    with TestClient(app) as c:
        h, _ = _login(c, "body@example.com")
        r = c.put("/api/settings/profile", headers=h, json={"height_cm": 185, "inseam_cm": 89, "weight_kg": 78})
        assert r.status_code == 200 and r.json()["inseam_cm"] == 89
        assert c.get("/api/me", headers=h).json()["height_cm"] == 185
        fields = c.get("/api/fitting/fields", headers=h).json()
        assert fields["body"] == {"height_cm": 185.0, "inseam_cm": 89.0}
        assert fields["typical"]["saddle_height"]["lo"] == 86.5
        by_key = {f["key"]: f for f in fields["fields"]}
        assert by_key["saddle_height"]["ref"] == "inseam" and by_key["drop"]["ref"] == "height"
        assert by_key["bar_width"]["ref"] is None


def test_implausible_inseam_is_refused():
    with TestClient(app) as c:
        h, _ = _login(c, "body2@example.com")
        assert c.put("/api/settings/profile", headers=h, json={"height_cm": 170, "inseam_cm": 140}).status_code == 422
        assert c.put("/api/settings/profile", headers=h, json={"inseam_cm": 30}).status_code == 422
        assert c.put("/api/settings/profile", headers=h, json={"height_cm": 170, "inseam_cm": 79}).status_code == 200


def test_fittings_across_bikes_for_copying():
    with TestClient(app) as c:
        h, _ = _login(c, "copy@example.com")
        a = c.post("/api/bikes", headers=h, json={"name": "Rennrad", "type": "road"}).json()
        b = c.post("/api/bikes", headers=h, json={"name": "Gravel", "type": "gravel"}).json()
        c.post(f"/api/bikes/{a['id']}/fittings", headers=h,
               json={"fitted_on": "2026-11-21", "optimized": {"saddle_height": 79.2}, "crank_mm": 172.5})
        rows = c.get("/api/fittings", headers=h).json()
        assert len(rows) == 1 and rows[0]["bike_name"] == "Rennrad" and rows[0]["optimized"]["saddle_height"] == 79.2
        assert rows[0]["bike_id"] == a["id"] != b["id"]


# ---------- Kopplung ----------

def test_link_lifecycle():
    fitlink._reset()
    with TestClient(app) as c:
        h, _ = _login(c, "link@example.com")
        first = c.post("/api/fit/link", headers=h).json()
        assert len(first["code"]) == 6 and first["expires_in"] > 0 and first["phone_connected"] is False
        assert all(ch in fitlink.ALPHABET for ch in first["code"])          # keine verwechselbaren Zeichen
        assert c.get("/api/fit/link", headers=h).json()["code"] == first["code"]
        second = c.post("/api/fit/link", headers=h).json()
        assert second["code"] != first["code"] and len(fitlink._pairings) == 1   # ungenutzte alte Kopplung ist weg
        assert c.delete(f"/api/fit/link/{second['code']}", headers=h).status_code == 204
        assert c.get("/api/fit/link", headers=h).json()["code"] is None


def test_link_belongs_to_one_account():
    fitlink._reset()
    with TestClient(app) as c:
        mine, _ = _login(c, "mine@example.com")
        other, other_token = _login(c, "other@example.com")
        code = c.post("/api/fit/link", headers=mine).json()["code"]
        assert c.get("/api/fit/link", headers=other).json()["code"] is None   # fremde Kopplung bleibt unsichtbar
        c.delete(f"/api/fit/link/{code}", headers=other)
        assert code in fitlink._pairings                                      # und unantastbar
        try:
            with c.websocket_connect(f"/api/fit/signal/{code}?role=guest", subprotocols=["bearer", other_token]):
                raise AssertionError("fremdes Konto durfte sich nicht verbinden")
        except Exception as exc:  # noqa: BLE001 - Starlette meldet den Abbruch je nach Version anders
            assert "AssertionError" not in type(exc).__name__


def test_signal_relays_between_both_devices():
    """Der Server reicht die Verbindungsdaten durch und liest sie nicht aus."""
    fitlink._reset()
    with TestClient(app) as c:
        h, token = _login(c, "pair@example.com")
        code = c.post("/api/fit/link", headers=h).json()["code"]
        subs = ["bearer", token]
        with c.websocket_connect(f"/api/fit/signal/{code}?role=host", subprotocols=subs) as host:
            assert host.receive_json() == {"type": "ready", "role": "host", "peer": False}
            with c.websocket_connect(f"/api/fit/signal/{code}?role=guest", subprotocols=subs) as guest:
                assert guest.receive_json()["peer"] is True
                assert host.receive_json() == {"type": "ready", "role": "host", "peer": True}  # eigene Rolle, Gegenstelle da
                assert c.get("/api/fit/link", headers=h).json()["phone_connected"] is True
                guest.send_text('{"type":"offer","sdp":{"type":"offer","sdp":"v=0 ..."}}')
                assert host.receive_json()["sdp"]["sdp"] == "v=0 ..."
                host.send_text('{"type":"answer","sdp":{"type":"answer","sdp":"v=0 !"}}')
                assert guest.receive_json()["type"] == "answer"
            assert host.receive_json() == {"type": "bye", "role": "guest"}


def test_unauthenticated_socket_is_closed():
    fitlink._reset()
    with TestClient(app) as c:
        h, _ = _login(c, "anon@example.com")
        code = c.post("/api/fit/link", headers=h).json()["code"]
        for subs in (None, ["bearer", "kein-echtes-token"]):
            try:
                with c.websocket_connect(f"/api/fit/signal/{code}?role=guest", subprotocols=subs):
                    raise AssertionError("ohne gültiges Token darf keine Verbindung zustande kommen")
            except Exception as exc:  # noqa: BLE001
                assert "AssertionError" not in type(exc).__name__
