"""Radzuordnung: Ausstattung als harte Regel, und ob ein einzelnes eindeutiges Merkmal reicht."""
import os
import tempfile
from datetime import datetime, timedelta

os.environ.setdefault("DATABASE_URL", f"sqlite:///{tempfile.mkdtemp()}/test.db")
os.environ.setdefault("WEATHER_ENABLED", "false")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import select  # noqa: E402

from app import suggest  # noqa: E402
from app.database import SessionLocal  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Activity, Bike, User  # noqa: E402

T0 = datetime(2026, 4, 1, 12, 0)


def _user(c, email):
    r = c.post("/api/auth/register", json={"email": email, "password": "geheim1234"})
    h = {"Authorization": f"Bearer {r.json()['access_token']}"}
    with SessionLocal() as db:
        return h, db.scalar(select(User).where(User.email == email)).id


def _bikes(uid, *, power_meter=(None, None)):
    with SessionLocal() as db:
        a = Bike(user_id=uid, name="Rennrad", type="road", power_meter=power_meter[0])
        b = Bike(user_id=uid, name="Gravel", type="gravel", power_meter=power_meter[1])
        db.add_all([a, b])
        db.commit()
        return a.id, b.id


def _ride(uid, bike_id, i, *, power, cadence=85, lat=None, lng=None, dist=50.0, speed=26.0, source="intervals", terrain="road"):
    return Activity(user_id=uid, bike_id=bike_id, name=f"Fahrt {i}", start_date=T0 + timedelta(days=i), distance_km=dist,
                    moving_time_s=int(dist / speed * 3600), avg_power=power, avg_cadence=cadence,
                    source=source, terrain=terrain, start_lat=lat, start_lng=lng)


def _suggest(uid, target_id):
    with SessionLocal() as db:
        target = db.get(Activity, target_id)
        return suggest.suggest_bikes(db, uid, [target]).get(target_id)


def test_single_decisive_feature_is_enough():
    """Unterscheiden sich zwei Räder nur darin, dass eines Leistungsdaten aufzeichnet, reicht das für die Zuordnung.

    Vorher kam hier kein Vorschlag: Die Dämpfung halbierte auch das einzige unterscheidende Merkmal,
    die Sicherheit blieb mit rund 88 % knapp unter der Schwelle von 90 %.
    """
    with TestClient(app) as c:
        h, uid = _user(c, "eq1@example.com")
        road, gravel = _bikes(uid)
        with SessionLocal() as db:
            for i in range(25):                      # alles gleich: Quelle, Fahrtart, Tempo, Trittfrequenz
                db.add(_ride(uid, road, i, power=200))
                db.add(_ride(uid, gravel, i, power=0))
            t = _ride(uid, None, 99, power=210)
            db.add(t)
            db.commit()
            tid = t.id
        s = _suggest(uid, tid)
        assert s and s["bike_id"] == road and "Leistungsdaten" in s["reason"]
        assert h  # der Zugang wird für die API-Prüfung unten gebraucht


def test_declared_power_meter_works_without_any_history():
    """Die Angabe am Rad wirkt sofort, auch wenn es noch gar keine zugeordneten Fahrten gibt."""
    with TestClient(app) as c:
        h, uid = _user(c, "eq2@example.com")
        road, gravel = _bikes(uid, power_meter=(True, False))
        with SessionLocal() as db:
            db.add(_ride(uid, road, 0, power=180))   # eine einzige Fahrt, viel zu wenig zum Lernen
            t = _ride(uid, None, 99, power=205)
            db.add(t)
            db.commit()
            tid = t.id
        s = _suggest(uid, tid)
        assert s["bike_id"] == road
        assert s["reason"] == "Leistungsdaten aufgezeichnet; „Gravel“ hat keinen Leistungsmesser"
        # und die automatische Zuordnung übernimmt das auch
        with SessionLocal() as db:
            assert suggest.auto_assign(db, uid) == 1
            done = db.get(Activity, tid)
            assert done.bike_id == road and done.bike_auto is True
        assert c.get(f"/api/activities/{tid}", headers=h).json()["bike_id"] == road


def test_rule_applies_only_in_one_direction():
    """Ohne Leistungsdaten sagt die Angabe nichts: Der Messer kann aus gewesen sein."""
    with TestClient(app) as c:
        _, uid = _user(c, "eq3@example.com")
        road, gravel = _bikes(uid, power_meter=(True, False))
        with SessionLocal() as db:
            t = _ride(uid, None, 99, power=0, cadence=0)
            db.add(t)
            db.commit()
            tid = t.id
        assert _suggest(uid, tid) is None            # kein Rückschluss auf das Gravelrad


def test_declaration_rules_out_bikes_in_the_similar_rides_step():
    """Auch der Schritt „ähnliche Fahrten“ darf kein Rad vorschlagen, das die Fahrt nicht gefahren haben kann."""
    with TestClient(app) as c:
        _, uid = _user(c, "eq4@example.com")
        road, gravel = _bikes(uid, power_meter=(True, False))
        with SessionLocal() as db:
            for i in range(6):                        # lauter ähnliche Fahrten, alle mit dem Gravelrad
                db.add(_ride(uid, gravel, i, power=0, lat=52.5, lng=13.4))
            t = _ride(uid, None, 99, power=240, lat=52.5, lng=13.4)   # gleiche Strecke, aber mit Leistungsdaten
            db.add(t)
            db.commit()
            tid = t.id
        s = _suggest(uid, tid)
        assert s is not None and s["bike_id"] == road and "Leistungsmesser" in s["reason"]


def test_unknown_declaration_keeps_the_learned_behaviour():
    """Ohne Angabe bleibt alles wie bisher: Es entscheidet, was aus den bisherigen Fahrten gelernt wurde."""
    with TestClient(app) as c:
        _, uid = _user(c, "eq5@example.com")
        road, gravel = _bikes(uid)                   # beide ohne Angabe
        with SessionLocal() as db:
            for i in range(6):
                db.add(_ride(uid, gravel, i, power=0, lat=52.5, lng=13.4))
            t = _ride(uid, None, 99, power=240, lat=52.5, lng=13.4)
            db.add(t)
            db.commit()
            tid = t.id
        s = _suggest(uid, tid)
        assert s["bike_id"] == gravel and "ähnlichen Fahrten" in s["reason"]


def test_power_meter_survives_the_api():
    with TestClient(app) as c:
        h, uid = _user(c, "eq6@example.com")
        bike = c.post("/api/bikes", headers=h, json={"name": "Aero", "type": "road", "power_meter": True}).json()
        assert bike["power_meter"] is True
        c.put(f"/api/bikes/{bike['id']}", headers=h, json={"name": "Aero", "type": "road", "power_meter": False})
        assert c.get("/api/bikes", headers=h).json()[0]["power_meter"] is False


def test_impossible_declaration_is_ignored_instead_of_blocking():
    """Behauptet die Angabe, kein Rad könne es gewesen sein, wird sie übergangen statt alles zu blockieren."""
    with TestClient(app) as c:
        _, uid = _user(c, "eq7@example.com")
        with SessionLocal() as db:
            a = Bike(user_id=uid, name="A", type="road", power_meter=False)
            b = Bike(user_id=uid, name="B", type="road", power_meter=False)
            db.add_all([a, b])
            db.flush()
            for i in range(6):
                db.add(_ride(uid, b.id, i, power=0, lat=52.5, lng=13.4))
            t = _ride(uid, None, 99, power=240, lat=52.5, lng=13.4)
            db.add(t)
            db.commit()
            tid, bid = t.id, b.id
        s = _suggest(uid, tid)
        assert s is not None and s["bike_id"] == bid   # fällt auf die ähnlichen Fahrten zurück
