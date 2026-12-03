"""Wie gut trifft die Radzuordnung? Messung mit erfundener, aber plausibler Vorgeschichte.

Aufruf: python -m tools.eval_suggest   (aus dem Ordner backend, mit installierten Abhängigkeiten)

Zwei Fälle werden durchgerechnet:
  1. Rennrad gegen Gravel: viele Unterschiede (Leistung, Tempo, Fahrtart, Startort).
  2. Zwei Rennräder, die sich nur im Leistungsmesser unterscheiden. Der harte Fall.
Jeweils einmal ohne und einmal mit der Angabe „Leistungsmesser“ am Rad.

Die Daten sind erfunden; die Zahlen zeigen das Verhalten des Verfahrens, nicht die Genauigkeit auf echten Fahrten.
Acht Prozent der Fahrten mit Leistungsmesser haben absichtlich keine Leistungsdaten (Messer aus, leerer Akku).
"""
import os, random, sys, tempfile
os.environ["DATABASE_URL"] = f"sqlite:///{tempfile.mkdtemp()}/eval.db"
os.environ["WEATHER_ENABLED"] = "false"; os.environ["ALLOW_REGISTRATION"] = "true"
sys.path.insert(0, "/home/claude/bikehelper-repo/backend")
from datetime import datetime, timedelta
from fastapi.testclient import TestClient
from sqlalchemy import select
from app.database import SessionLocal
from app.main import app
from app.models import Activity, Bike, User
from app import suggest

T0 = datetime(2026, 1, 1, 8, 0)
rnd = random.Random(7)

def reseed():
    global rnd
    rnd = random.Random(7)

def make(uid, bike_id, i, kind):
    """road: Leistungsmesser, schnell, Start zuhause. gravel: ohne Leistung, langsamer, wechselnde Startpunkte."""
    if kind == "road" or kind == "aero":
        dist = rnd.gauss(70, 18); speed = rnd.gauss(28, 2)
        power = 0 if rnd.random() < 0.08 else rnd.gauss(205, 20)      # 8 % der Fahrten ohne Leistung (Messer aus)
        lat, lng = 52.52 + rnd.gauss(0, 0.001), 13.40 + rnd.gauss(0, 0.001)
        terrain, cad = "road", rnd.gauss(88, 4)
        if kind == "aero" and HARD:      # zweites Rennrad: gleiche Strecken, gleiches Tempo, nur ohne Leistungsmesser
            power = 0
    else:
        dist = rnd.gauss(45, 15); speed = rnd.gauss(21, 2)
        power, terrain, cad = 0, "gravel", 0
        lat, lng = 52.52 + rnd.gauss(0, 0.02), 13.40 + rnd.gauss(0, 0.02)
    dist = max(8, dist)
    return Activity(user_id=uid, bike_id=bike_id, name=f"{kind}{i}", start_date=T0 + timedelta(days=i, hours=rnd.randint(0, 10)),
                    distance_km=round(dist, 1), moving_time_s=int(dist / max(12, speed) * 3600),
                    avg_power=round(max(0, power)), avg_cadence=round(max(0, cad)), source="intervals",
                    terrain=terrain, start_lat=lat, start_lng=lng)

def run(declare, n_hist=40, n_test=60, hard=False):
    reseed()
    with TestClient(app) as c:
        email = f"eval{int(declare)}{int(hard)}@example.com"
        reg = c.post("/api/auth/register", json={"email": email, "password": "geheim1234"})
        assert reg.status_code < 400, reg.text
        with SessionLocal() as db:
            uid = db.scalar(select(User).where(User.email == email)).id
            second = "aero" if hard else "gravel"
            road = Bike(user_id=uid, name="Rennrad", type="road", power_meter=True if declare else None)
            grav = Bike(user_id=uid, name=("Zweitrennrad" if hard else "Gravel"), type="road" if hard else "gravel",
                        power_meter=False if declare else None)
            db.add_all([road, grav]); db.flush()
            for i in range(n_hist):
                db.add(make(uid, road.id, i, "road")); db.add(make(uid, grav.id, i, second))
            truth = {}
            for j in range(n_test):
                kind = "road" if j % 2 == 0 else second
                a = make(uid, None, 500 + j, kind)
                db.add(a); db.flush()
                truth[a.id] = road.id if kind == "road" else grav.id
            db.commit()
            targets = db.scalars(select(Activity).where(Activity.user_id == uid, Activity.bike_id.is_(None))).all()
            got = suggest.suggest_bikes(db, uid, targets)
        hit = sum(1 for aid, s in got.items() if s["bike_id"] == truth[aid])
        wrong = [(aid, got[aid]["reason"]) for aid in got if got[aid]["bike_id"] != truth[aid]]
        return len(got), len(truth), hit, wrong

HARD = False
for hard in (False, True):
    globals()["HARD"] = hard
    print("\n== " + ("Zwei Rennräder, Unterschied NUR der Leistungsmesser" if hard else "Rennrad gegen Gravel (viele Unterschiede)") + " ==")
    for declare in (False, True):
        n, total, hit, wrong = run(declare, hard=hard)
        label = "mit Angabe am Rad" if declare else "ohne Angabe (nur gelernt)"
        print(f"  {label:28s}: zugeordnet {n}/{total} ({100*n/total:.0f} %), davon richtig {hit}/{max(1,n)} ({100*hit/max(1,n):.0f} %)")
        for aid, why in wrong[:2]:
            print(f"      falsch: {why[:110]}")
