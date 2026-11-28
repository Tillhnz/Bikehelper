"""Bikefitting: Messwerte aus dem Maßblatt des Fitters je Rad (Ausgangsposition und optimierte Position)."""
from datetime import date, datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Bike, BikeFitCapture, BikeFitting, User
from ..security import current_user
from .garage import _own_bike

router = APIRouter(prefix="/api", tags=["fitting"])

# Felder des Maßblatts: Schlüssel -> (Bezeichnung, Einheit, Art, kleinster, größter Wert, Bezugsmaß).
# Art: num oder text. Bezugsmaß: inseam oder height, dann zeigt die App den Wert auch als Anteil des Körpers.
FIELDS: dict[str, tuple[str, str, str, float, float, str | None]] = {
    "saddle_height": ("Sattelhöhe", "cm", "num", 40, 110, "inseam"),
    "saddle_setback": ("Sattelversatz", "cm", "num", -30, 30, "inseam"),
    "saddle_to_bar": ("Sattelspitze bis Armauflagen oder Lenker", "cm", "num", 30, 100, "height"),
    "drop": ("Überhöhung", "cm", "num", -15, 35, "height"),
    "bar_width": ("Lenkerbreite", "mm", "num", 250, 560, None),
    "stem_length": ("Vorbaulänge", "mm", "num", 30, 200, None),
    "stem_angle": ("Vorbauwinkel", "°", "num", -40, 40, None),
    "saddle_tilt": ("Sattelneigung", "°", "num", -20, 20, None),
    "lever_tilt": ("Bremsgriffneigung", "", "text", 0, 0, None),
}

# Nur dort, wo es eine verbreitete Faustregel gibt. Sattelhöhe: etwa 88,3 % der Innenbeinlänge (nach Greg LeMond),
# Kurbellänge: rund 20 bis 21,5 % der Innenbeinlänge. Für die übrigen Maße gibt es keinen belastbaren Richtwert,
# der Anteil dient dort nur zum Vergleichen und Übertragen.
TYPICAL = {"saddle_height": (86.5, 89.5), "crank": (20.0, 21.5)}


def _clean(values: dict | None) -> dict:
    out: dict = {}
    for key, raw in (values or {}).items():
        spec = FIELDS.get(key)
        if spec is None:
            raise ValueError(f"Unbekanntes Feld: {key}")
        if raw is None or raw == "":
            continue
        label, _, kind, lo, hi = spec[:5]
        if kind == "text":
            out[key] = str(raw).strip()[:60]
            continue
        try:
            num = float(raw)
        except (TypeError, ValueError):
            raise ValueError(f"{label}: bitte eine Zahl angeben") from None
        if not lo <= num <= hi:
            raise ValueError(f"{label}: {num:g} liegt außerhalb von {lo:g} bis {hi:g}")
        out[key] = num
    return out


class FittingIn(BaseModel):
    fitted_on: date
    fitter: str | None = Field(default=None, max_length=120)
    saddle_model: str | None = Field(default=None, max_length=80)
    pedal_system: str | None = Field(default=None, max_length=80)
    crank_mm: float | None = Field(default=None, ge=120, le=200)
    frame_size: str | None = Field(default=None, max_length=40)
    initial: dict = {}
    optimized: dict = {}
    notes: str | None = Field(default=None, max_length=2000)

    @field_validator("initial", "optimized")
    @classmethod
    def _values(cls, v):
        return _clean(v)


class FittingOut(FittingIn):
    id: int
    bike_id: int


def _out(f: BikeFitting) -> FittingOut:
    return FittingOut(id=f.id, bike_id=f.bike_id, fitted_on=f.fitted_on, fitter=f.fitter, saddle_model=f.saddle_model,
                      pedal_system=f.pedal_system, crank_mm=f.crank_mm, frame_size=f.frame_size, initial=f.initial or {},
                      optimized=f.optimized or {}, notes=f.notes)


def _own_fitting(db: Session, user: User, fitting_id: int) -> BikeFitting:
    f = db.get(BikeFitting, fitting_id)
    if not f or f.user_id != user.id:
        raise HTTPException(404, "Fitting nicht gefunden")
    return f


def _apply(f: BikeFitting, data: FittingIn) -> None:
    f.fitted_on, f.fitter, f.saddle_model, f.pedal_system = data.fitted_on, data.fitter or None, data.saddle_model or None, data.pedal_system or None
    f.crank_mm, f.frame_size, f.notes = data.crank_mm, data.frame_size or None, data.notes or None
    f.initial, f.optimized = data.initial, data.optimized


@router.get("/fitting/fields")
def fitting_fields(user: User = Depends(current_user)):
    """Felder des Maßblatts und die Körpermaße, mit denen die App Anteile ausrechnen kann."""
    return {
        "fields": [{"key": k, "label": v[0], "unit": v[1], "kind": v[2], "min": v[3], "max": v[4], "ref": v[5]} for k, v in FIELDS.items()],
        "body": {"height_cm": user.height_cm, "inseam_cm": user.inseam_cm},
        "typical": {k: {"lo": lo, "hi": hi} for k, (lo, hi) in TYPICAL.items()},
    }


@router.get("/fittings")
def all_fittings(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Alle Fittings des Nutzers mit Radnamen, um Werte auf ein anderes Rad zu übertragen."""
    rows = db.execute(
        select(BikeFitting, Bike.name).join(Bike, Bike.id == BikeFitting.bike_id)
        .where(BikeFitting.user_id == user.id).order_by(BikeFitting.fitted_on.desc(), BikeFitting.id.desc())
    ).all()
    return [{**_out(f).model_dump(mode="json"), "bike_name": name} for f, name in rows]


@router.get("/bikes/{bike_id}/fittings", response_model=list[FittingOut])
def list_fittings(bike_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _own_bike(db, user, bike_id)
    rows = db.scalars(select(BikeFitting).where(BikeFitting.bike_id == bike_id).order_by(BikeFitting.fitted_on.desc(), BikeFitting.id.desc())).all()
    return [_out(f) for f in rows]


@router.post("/bikes/{bike_id}/fittings", response_model=FittingOut, status_code=201)
def add_fitting(bike_id: int, data: FittingIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _own_bike(db, user, bike_id)
    f = BikeFitting(user_id=user.id, bike_id=bike_id)
    _apply(f, data)
    db.add(f)
    db.commit()
    return _out(f)


@router.put("/fittings/{fitting_id}", response_model=FittingOut)
def update_fitting(fitting_id: int, data: FittingIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    f = _own_fitting(db, user, fitting_id)
    _apply(f, data)
    db.commit()
    return _out(f)


@router.delete("/fittings/{fitting_id}", status_code=204)
def delete_fitting(fitting_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    db.delete(_own_fitting(db, user, fitting_id))
    db.commit()


# ---------- Kameraanalyse: gespeicherte Messungen ----------

CAPTURE_KEYS = {
    "side": {"knee_bdc": (60, 200), "knee_min": (20, 200), "knee_spread": (0, 90), "hip_min": (10, 180),
             "back": (0, 90), "elbow": (60, 200), "arm_torso": (10, 180), "ankle": (30, 200),
             "cadence": (20, 200), "cycles": (0, 500), "frames": (0, 100000)},
    "front": {"knee_dev_l": (-60, 60), "knee_dev_r": (-60, 60), "knee_sway_l": (0, 120), "knee_sway_r": (0, 120),
              "pelvis_tilt": (0, 45), "pelvis_range": (0, 90), "shoulder_tilt": (0, 45), "frames": (0, 100000)},
}


class CaptureIn(BaseModel):
    metrics: dict
    note: str | None = Field(default=None, max_length=300)

    @field_validator("metrics")
    @classmethod
    def _metrics(cls, v):
        out: dict = {}
        for view, vals in v.items():
            if view not in CAPTURE_KEYS or not isinstance(vals, dict):
                raise ValueError("Unbekannte Ansicht in den Messwerten.")
            clean = {}
            for k, n in vals.items():
                if k not in CAPTURE_KEYS[view]:
                    raise ValueError(f"Unbekannter Messwert: {k}")
                lo, hi = CAPTURE_KEYS[view][k]
                if isinstance(n, bool) or not isinstance(n, (int, float)) or not lo <= n <= hi:
                    raise ValueError(f"Wert außerhalb des Bereichs: {k}")
                clean[k] = round(float(n), 1)
            if clean:
                out[view] = clean
        if not out:
            raise ValueError("Keine Messwerte übergeben.")
        return out


def _capture_out(c: BikeFitCapture) -> dict:
    return {"id": c.id, "at": c.at.isoformat() + "Z", "metrics": c.metrics, "note": c.note}


@router.get("/bikes/{bike_id}/fit-captures")
def list_captures(bike_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _own_bike(db, user, bike_id)
    rows = db.scalars(select(BikeFitCapture).where(BikeFitCapture.bike_id == bike_id, BikeFitCapture.user_id == user.id)
                      .order_by(BikeFitCapture.at.desc()).limit(30)).all()
    return [_capture_out(c) for c in rows]


@router.post("/bikes/{bike_id}/fit-captures", status_code=201)
def add_capture(bike_id: int, data: CaptureIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _own_bike(db, user, bike_id)
    c = BikeFitCapture(user_id=user.id, bike_id=bike_id, at=datetime.utcnow(), metrics=data.metrics, note=data.note)
    db.add(c)
    db.commit()
    return _capture_out(c)


@router.delete("/fit-captures/{capture_id}", status_code=204)
def delete_capture(capture_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    c = db.get(BikeFitCapture, capture_id)
    if not c or c.user_id != user.id:
        raise HTTPException(404, "Messung nicht gefunden")
    db.delete(c)
    db.commit()
