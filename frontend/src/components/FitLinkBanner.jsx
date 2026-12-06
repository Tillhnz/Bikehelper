import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "../api.js";
import { OWN_LINK_KEY } from "./fitLink.js";

// Läuft am Laptop eine Kameraanalyse, soll das Handy das von selbst merken: Dieser Hinweis erscheint
// auf jeder Seite, solange eine Kopplung dieses Kontos offen ist. Das Gerät, das die Kopplung gestartet
// hat, sieht ihn nicht, und ein abgelehnter Hinweis bleibt für diesen Code weg.
const POLL_MS = 20000;
const MINE = OWN_LINK_KEY;            // Code, den dieses Gerät selbst gestartet hat
const HIDDEN = "bh-fit-hidden-code";

const read = (key) => { try { return sessionStorage.getItem(key); } catch { return null; } };

export default function FitLinkBanner() {
  const [link, setLink] = useState(null);
  const nav = useNavigate();
  const { pathname } = useLocation();

  const check = useCallback(async () => {
    if (document.visibilityState !== "visible") return;
    try {
      const r = await api.get("/fit/link");
      const own = r.code && r.code === read(MINE);
      const hidden = r.code && r.code === read(HIDDEN);
      setLink(r.code && !own && !hidden && !r.phone_connected ? r : null);
    } catch { setLink(null); }
  }, []);

  useEffect(() => {
    if (pathname === "/zweitkamera") { setLink(null); return undefined; }
    check();
    const id = setInterval(check, POLL_MS);
    document.addEventListener("visibilitychange", check);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", check); };
  }, [check, pathname]);

  if (!link) return null;
  return (
    <div className="fit-call" role="status">
      <span>Am anderen Gerät läuft ein Bikefitting und wartet auf eine Kamera.</span>
      <span className="fit-call-acts">
        <button type="button" className="btn small primary" onClick={() => nav(`/zweitkamera#${link.code}`)}>Kamera senden</button>
        <button type="button" className="link small" aria-label="Hinweis ausblenden"
          onClick={() => { try { sessionStorage.setItem(HIDDEN, link.code); } catch { /* ohne Speicher */ } setLink(null); }}>später</button>
      </span>
    </div>
  );
}
