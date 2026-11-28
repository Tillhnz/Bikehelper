"""Handy als zweite Kamera für die Kameraanalyse.

Der Server vermittelt nur den Verbindungsaufbau (WebRTC-Signalisierung): Er reicht kurze Textnachrichten
zwischen Laptop und Handy hin und her. Das Videobild läuft danach direkt von Gerät zu Gerät und kommt
nie am Server an. Beide Geräte müssen am selben Konto angemeldet sein.

Die Kopplungen liegen im Arbeitsspeicher. Das reicht, weil BikeHelper mit einem einzigen Serverprozess
läuft; nach einem Neustart koppelt man einfach neu.
"""
import secrets
import time
from dataclasses import dataclass, field

import jwt
from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from sqlalchemy.orm import Session

from ..config import settings
from ..database import SessionLocal
from ..models import User
from ..security import current_user

router = APIRouter(prefix="/api", tags=["fitlink"])

ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # ohne I, O, 0 und 1: am Handy nicht zu verwechseln
CODE_LEN = 6
TTL_S = 15 * 60          # eine Kopplung gilt eine Viertelstunde
MAX_MSG = 64 * 1024      # Signalnachrichten sind klein; alles Größere ist nicht von uns
MAX_SESSIONS = 200


@dataclass
class Pairing:
    code: str
    user_id: int
    created: float
    peers: dict[str, WebSocket] = field(default_factory=dict)   # "host" (Laptop) und "guest" (Handy)


_pairings: dict[str, Pairing] = {}


def _sweep() -> None:
    now = time.time()
    for code in [c for c, p in _pairings.items() if now - p.created > TTL_S and not p.peers]:
        _pairings.pop(code, None)


def _new_code() -> str:
    while True:
        code = "".join(secrets.choice(ALPHABET) for _ in range(CODE_LEN))
        if code not in _pairings:
            return code


def _active(user_id: int) -> Pairing | None:
    now = time.time()
    live = [p for p in _pairings.values() if p.user_id == user_id and now - p.created <= TTL_S]
    return max(live, key=lambda p: p.created) if live else None


def _info(p: Pairing) -> dict:
    return {
        "code": p.code,
        "expires_in": max(0, int(TTL_S - (time.time() - p.created))),
        "phone_connected": "guest" in p.peers,
        "path": f"/zweitkamera#{p.code}",
    }


@router.post("/fit/link", status_code=201)
def create_link(user: User = Depends(current_user)):
    """Neue Kopplung starten. Der Laptop zeigt den Code, das Handy holt ihn sich oder tippt ihn ein."""
    _sweep()
    if len(_pairings) >= MAX_SESSIONS:
        raise HTTPException(503, "Gerade laufen zu viele Kopplungen. Versuche es in ein paar Minuten noch einmal.")
    for code, p in [(c, p) for c, p in _pairings.items() if p.user_id == user.id and not p.peers]:
        _pairings.pop(code, None)   # alte, ungenutzte Kopplung desselben Kontos aufräumen
    p = Pairing(code=_new_code(), user_id=user.id, created=time.time())
    _pairings[p.code] = p
    return _info(p)


@router.get("/fit/link")
def link_status(user: User = Depends(current_user)):
    """Offene Kopplung dieses Kontos. Das Handy findet so den Laptop, ohne dass man etwas abtippt."""
    _sweep()
    p = _active(user.id)
    return _info(p) if p else {"code": None}


@router.delete("/fit/link/{code}", status_code=204)
def drop_link(code: str, user: User = Depends(current_user)):
    p = _pairings.get(code.upper())
    if p and p.user_id == user.id:
        _pairings.pop(p.code, None)


def _user_from_token(token: str, db: Session) -> User | None:
    try:
        payload = jwt.decode(token, settings.secret_key, algorithms=["HS256"])
        user = db.get(User, int(payload["sub"]))
    except (jwt.PyJWTError, KeyError, ValueError):
        return None
    if user is None or payload.get("tv", 0) != (user.token_version or 0) or user.active is False:
        return None
    return user


@router.websocket("/fit/signal/{code}")
async def signal(ws: WebSocket, code: str, role: str = "guest"):
    """Reicht die Verbindungsdaten zwischen beiden Geräten durch. Mehr passiert hier nicht.

    Angemeldet wird über das Unterprotokoll ("bearer", <Token>), damit das Token nicht in der Adresse
    und damit in Server-Protokollen landet.
    """
    offered = [x.strip() for x in (ws.headers.get("sec-websocket-protocol") or "").split(",") if x.strip()]
    token = offered[1] if len(offered) >= 2 and offered[0] == "bearer" else None
    if role not in ("host", "guest") or not token:
        await ws.close(code=4401)
        return
    with SessionLocal() as db:
        user = _user_from_token(token, db)
    if user is None:
        await ws.close(code=4401)
        return

    _sweep()
    p = _pairings.get(code.upper())
    if p is None or p.user_id != user.id or time.time() - p.created > TTL_S:
        await ws.close(code=4404)
        return
    if role in p.peers:
        await ws.close(code=4409)   # dieselbe Rolle ist schon verbunden
        return

    await ws.accept(subprotocol="bearer")
    p.peers[role] = ws
    other = "guest" if role == "host" else "host"
    try:
        await ws.send_json({"type": "ready", "role": role, "peer": other in p.peers})
        if (peer := p.peers.get(other)) is not None:
            await peer.send_json({"type": "ready", "role": other, "peer": True})
        while True:
            raw = await ws.receive_text()
            if len(raw) > MAX_MSG:
                continue
            peer = p.peers.get(other)
            if peer is not None:
                await peer.send_text(raw)      # unverändert weiterreichen, der Server liest nicht mit
    except WebSocketDisconnect:
        pass
    except RuntimeError:
        pass
    finally:
        if p.peers.get(role) is ws:
            p.peers.pop(role, None)
        peer = p.peers.get(other)
        if peer is not None:
            try:
                await peer.send_json({"type": "bye", "role": role})
            except RuntimeError:
                pass
        if not p.peers and time.time() - p.created > TTL_S:
            _pairings.pop(p.code, None)


@router.get("/fit/ice")
def ice_servers(user: User = Depends(current_user)):
    """STUN/TURN-Server für die Direktverbindung. Ohne Eintrag klappt sie nur im selben Netz."""
    out = []
    if settings.fit_stun_url:
        out.append({"urls": settings.fit_stun_url})
    if settings.fit_turn_url:
        turn = {"urls": settings.fit_turn_url}
        if settings.fit_turn_user:
            turn["username"] = settings.fit_turn_user
            turn["credential"] = settings.fit_turn_password or ""
        out.append(turn)
    return {"ice_servers": out, "same_network_only": not out}


# Für Tests und den Neustart: Kopplungen zurücksetzen
def _reset() -> None:
    _pairings.clear()
