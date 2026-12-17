import os
import tempfile

os.environ.setdefault("DATABASE_URL", f"sqlite:///{tempfile.mkdtemp()}/test.db")
os.environ.setdefault("WEATHER_ENABLED", "false")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import select  # noqa: E402

from app.database import SessionLocal  # noqa: E402
from app.main import app  # noqa: E402


def test_frame_policy_from_settings():
    with TestClient(app) as c:
        from app.models import User
        from app.security import create_token
        c.post("/api/auth/register", json={"email": "embed@example.com", "password": "geheim1234"})
        with SessionLocal() as db:
            admin = {"Authorization": f"Bearer {create_token(db.scalar(select(User).order_by(User.id).limit(1)))}"}
        assert "x-bh-frame-ancestors" not in c.get("/api/frame-policy").headers
        r = c.put("/api/admin/settings", headers=admin, json={"values": {"frame_ancestors": "https://HA.example.de/lovelace/0, http://192.168.1.20:8123"}})
        assert r.status_code == 200, r.text
        h = c.get("/api/frame-policy")
        assert h.status_code == 204 and h.headers["x-bh-frame-ancestors"] == "'self' https://ha.example.de http://192.168.1.20:8123"
        assert c.put("/api/admin/settings", headers=admin, json={"values": {"frame_ancestors": "https://x.de; script-src *"}}).status_code == 422
        c.put("/api/admin/settings", headers=admin, json={"values": {"frame_ancestors": ""}})
        assert "x-bh-frame-ancestors" not in c.get("/api/frame-policy").headers


def test_token_slides():
    """Eingebettet bleibt man angemeldet: ein älteres Token wird über X-Refresh-Token erneuert."""
    import time
    from datetime import datetime, timedelta, timezone

    import jwt

    from app.config import settings
    from app.models import User
    from app.security import create_token

    with TestClient(app) as c:
        c.post("/api/auth/register", json={"email": "slide@example.com", "password": "geheim1234"})
        with SessionLocal() as db:
            user = db.scalar(select(User).order_by(User.id).limit(1))
            fresh = create_token(user)
            old = jwt.encode({"sub": str(user.id), "tv": user.token_version or 0,
                              "exp": datetime.now(timezone.utc) + timedelta(hours=12)},
                             settings.secret_key, algorithm="HS256")
        assert "x-refresh-token" not in c.get("/api/me", headers={"Authorization": f"Bearer {fresh}"}).headers
        r = c.get("/api/me", headers={"Authorization": f"Bearer {old}"})
        assert r.status_code == 200
        renewed = jwt.decode(r.headers["x-refresh-token"], settings.secret_key, algorithms=["HS256"])
        assert renewed["exp"] > time.time() + (settings.token_expire_days - 1) * 86400
