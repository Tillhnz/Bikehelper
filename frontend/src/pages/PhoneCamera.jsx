import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { CLOSE_TEXT, connectPeer, iceConfig, openSignal } from "../components/fitLink.js";

// Diese Seite öffnet man auf dem Handy: Sie schickt das Kamerabild an den Laptop, auf dem die
// Kameraanalyse läuft. Das Bild geht direkt von Gerät zu Gerät, nicht über den Server.
export default function PhoneCamera() {
  const [code, setCode] = useState((location.hash || "").replace("#", "").toUpperCase());
  const [found, setFound] = useState(null);     // offene Kopplung dieses Kontos
  const [stage, setStage] = useState("idle");   // idle | connecting | live | ended
  const [error, setError] = useState("");
  const [facing, setFacing] = useState("environment");
  const [state, setState] = useState("");
  const [ratio, setRatio] = useState(16 / 9);
  const video = useRef(null);
  const stream = useRef(null), signal = useRef(null), peer = useRef(null), wake = useRef(null);

  useEffect(() => {
    api.get("/fit/link").then((r) => { setFound(r.code ? r : null); if (r.code && !code) setCode(r.code); }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const stop = useCallback(() => {
    peer.current?.close(); peer.current = null;
    signal.current?.close(); signal.current = null;
    stream.current?.getTracks().forEach((t) => t.stop()); stream.current = null;
    wake.current?.release?.().catch(() => {}); wake.current = null;
  }, []);
  useEffect(() => stop, [stop]);

  async function start() {
    const c = code.trim().toUpperCase();
    if (c.length < 4) { setError("Bitte den Code vom Laptop eingeben."); return; }
    setError(""); setStage("connecting");
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error("Der Browser gibt die Kamera nur über HTTPS frei. Öffne BikeHelper über die https-Adresse.");
      }
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, frameRate: { ideal: 30 } },
        audio: false,
      });
      stream.current = s;
      if (video.current) { video.current.srcObject = s; await video.current.play().catch(() => {}); }
      try { wake.current = await navigator.wakeLock?.request("screen"); } catch { /* ohne Wachhalten geht es auch */ }

      const { iceServers } = await iceConfig();
      const sig = openSignal(c, "guest", {
        onMessage: (msg) => peer.current?.handle(msg).catch(() => setError("Die Verbindung ist fehlgeschlagen.")),
        onClose: (e) => {
          setStage((prev) => (prev === "live" ? "ended" : prev));
          if (CLOSE_TEXT[e.code]) setError(CLOSE_TEXT[e.code]);
        },
        onError: () => setError("Der Server ist nicht erreichbar."),
      });
      signal.current = sig;
      peer.current = connectPeer({
        role: "guest", signal: sig, stream: s, iceServers,
        onState: (st) => {
          setState(st);
          if (st === "connected") setStage("live");
          if (st === "failed") setError("Die Geräte haben sich nicht gefunden. Hängen Laptop und Handy im selben WLAN?");
          if (st === "closed" || st === "disconnected") setStage("ended");
        },
      });
    } catch (e) {
      setStage("idle");
      setError(e?.name === "NotAllowedError" ? "Der Zugriff auf die Kamera wurde abgelehnt." : e?.message || "Start nicht möglich.");
    }
  }

  function end() { stop(); setStage("ended"); setState(""); }

  return (
    <div className="page phone-cam">
      <h1>Handy als zweite Kamera</h1>
      <p className="muted">
        Dieses Handy schickt sein Kamerabild an den Laptop, auf dem das Bikefitting läuft. Das Bild geht direkt von Gerät
        zu Gerät, nicht über den Server, und wird hier nicht gespeichert.
      </p>

      {stage !== "live" && (
        <section className="panel">
          {found && <p className="ok small">Am Laptop wartet eine Kopplung mit dem Code <strong>{found.code}</strong>.</p>}
          <div className="inline-form">
            <label>Kopplungscode
              <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength="8"
                autoCapitalize="characters" autoCorrect="off" spellCheck="false" placeholder="z. B. K7P2XM" />
            </label>
            <label>Kamera
              <select value={facing} onChange={(e) => setFacing(e.target.value)} disabled={stage === "connecting"}>
                <option value="environment">Hauptkamera (hinten)</option>
                <option value="user">Selfie-Kamera (vorn)</option>
              </select>
            </label>
            <button className="btn primary" onClick={start} disabled={stage === "connecting"}>
              {stage === "connecting" ? "Verbinde …" : "Bild senden"}
            </button>
          </div>
          <p className="muted small">
            Stelle das Handy so auf, dass es die gewünschte Ansicht zeigt: von vorn mittig vors Rad, von der Seite im
            rechten Winkel, jeweils auf Hüfthöhe. Lass den Bildschirm an, solange gemessen wird.
          </p>
        </section>
      )}

      <section className="panel">
        <div className="cam-view" style={{ aspectRatio: ratio }}>
          <video ref={video} muted playsInline
            onLoadedMetadata={(e) => e.currentTarget.videoWidth && setRatio(e.currentTarget.videoWidth / e.currentTarget.videoHeight)} />
          {stage === "live" && <span className="cam-tag">verbunden · Bild läuft zum Laptop</span>}
          {stage === "connecting" && <span className="cam-tag">verbinde …{state ? ` ${state}` : ""}</span>}
        </div>
        {stage === "live" && (
          <div className="actions">
            <button className="btn" onClick={end}>Übertragung beenden</button>
          </div>
        )}
        {stage === "ended" && <p className="muted small">Die Übertragung ist beendet. Du kannst sie oben neu starten.</p>}
      </section>

      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
