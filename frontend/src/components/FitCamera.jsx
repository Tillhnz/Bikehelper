import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtDateTime } from "../api.js";
import { confirmDialog, toast } from "./feedback.jsx";
import { FRONT_RANGES, RANGES, advise, analyseFront, analyseSide, framePose } from "./fitPose.js";
import { drawPose, packPoses, poseAt } from "./fitDraw.js";
import { MAX_PER_BIKE, deleteClip, listClips, loadClip, saveClip } from "./fitClips.js";
import { CLOSE_TEXT, connectPeer, iceConfig, markOwnLink, openSignal } from "./fitLink.js";

// Kameraanalyse der Sitzposition. Aufnahme, Auswertung und Abspielen laufen im Browser:
// Die Bilder verlassen den Rechner nicht. Zum Server gehen nur Zahlen, und das nur auf Knopfdruck.
// Die Erkennung (MediaPipe Pose Landmarker) liegt unter /mediapipe/ und wird beim Bauen des Frontends abgelegt.
const LENGTHS = [10, 15, 20, 30, 45];   // wählbare Aufnahmedauer in Sekunden
const CAPTURE_S = 15;                   // Vorgabe
const STEP_FPS = 20;              // so dicht wird die Aufnahme nachher abgetastet
const PHONE = "__phone__";       // zweite Kamera über das eigene Handy
const LEADS = [0, 10, 15, 20];   // wählbarer Vorlauf vor der Aufnahme, in Sekunden
// Zum Ausprobieren, wenn eine Kamera das Bild beschneidet: verbreitete Aufnahmemodi.
const MODES = [["auto", "automatisch"], ["1920x1080", "1920 × 1080 (16:9)"], ["1280x720", "1280 × 720 (16:9)"],
  ["1280x960", "1280 × 960 (4:3)"], ["640x480", "640 × 480 (4:3)"]];

const VIEWS = {
  side: {
    name: "Seitenansicht", short: "Seite",
    how: "Kamera seitlich neben das Rad, im rechten Winkel, auf Hüfthöhe, 2 bis 3 m entfernt. Die ganze Person von Kopf bis Pedal muss ins Bild.",
    gives: "Kniewinkel, Hüfte, Rücken, Ellbogen",
  },
  front: {
    name: "Frontansicht", short: "Front",
    how: "Kamera mittig vor das Rad, auf Hüfthöhe. Hüfte, Knie und Füße müssen ins Bild, am besten in enger Kleidung.",
    gives: "Kniespur, Beckenschaukeln, Schulterschiefe",
  },
};

// Nur diese Zahlen gehen zum Server (passend zur Prüfung im Backend)
const SAVE_KEYS = {
  side: ["knee_bdc", "knee_min", "knee_spread", "hip_min", "back", "elbow", "arm_torso", "ankle", "cadence", "cycles", "frames"],
  front: ["knee_dev_l", "knee_dev_r", "knee_sway_l", "knee_sway_r", "pelvis_tilt", "pelvis_range", "shoulder_tilt", "frames"],
};
const forServer = (res) => Object.fromEntries(Object.entries(res)
  .flatMap(([view, m]) => (!m || m.error ? [] : [[view, Object.fromEntries(SAVE_KEYS[view].filter((k) => typeof m[k] === "number").map((k) => [k, m[k]]))]])));

const fmt = (x) => (x == null ? "–" : String(Math.round(x * 10) / 10).replace(".", ","));
const pct = (n) => `${Math.round(n * 100)} %`;

// ---------- Erkennung ----------

// Kurze Töne zum Start und Ende der Aufnahme. Der Tonkanal wird erst beim Klick geöffnet, vorher erlaubt ihn der Browser nicht.
let audio = null;
function beep(freq, ms = 160, when = 0) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === "suspended") audio.resume();
    const t0 = audio.currentTime + when;
    const osc = audio.createOscillator(), gain = audio.createGain();
    osc.type = "sine"; osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.3, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + ms / 1000);
    osc.connect(gain); gain.connect(audio.destination);
    osc.start(t0); osc.stop(t0 + ms / 1000 + 0.03);
  } catch { /* ohne Ton geht es auch */ }
}
const SOUNDS = {
  tick: () => beep(660, 90),
  start: () => { beep(880, 120); beep(1320, 180, 0.16); },
  stop: () => { beep(660, 150); beep(440, 260, 0.17); },
};

let visionLib = null;
async function makeLandmarker() {
  if (!visionLib) {
    const lib = await import("@mediapipe/tasks-vision");
    visionLib = { lib, fileset: await lib.FilesetResolver.forVisionTasks("/mediapipe/wasm") };
  }
  const { lib, fileset } = visionLib;
  const make = (delegate) => lib.PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: "/mediapipe/pose_landmarker_lite.task", delegate },
    runningMode: "VIDEO", numPoses: 1, minPoseDetectionConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  try { return await make("GPU"); } catch { return make("CPU"); }
}

const seek = (video, t) => new Promise((res) => {
  let fired = false;
  const go = () => { if (!fired) { fired = true; video.removeEventListener("seeked", go); res(); } };
  video.addEventListener("seeked", go);
  video.currentTime = t;
  setTimeout(go, 400);
});

/** Aufnahme Bild für Bild auswerten. Gibt die Messwerte und die Punkte je Bild zurück. */
async function analyseClip(blob, view, onProgress) {
  const landmarker = await makeLandmarker();
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.src = url; video.muted = true; video.playsInline = true; video.preload = "auto";
  try {
    await new Promise((res, rej) => {
      video.onloadeddata = () => res();
      video.onerror = () => rej(new Error("Die Aufnahme lässt sich nicht lesen."));
      setTimeout(() => rej(new Error("Die Aufnahme lässt sich nicht lesen.")), 15000);
    });
    let dur = video.duration;
    if (!Number.isFinite(dur) || dur <= 0) {                     // manche Browser melden die Länge erst am Ende
      await seek(video, 3600);
      dur = Number.isFinite(video.duration) ? video.duration : CAPTURE_S;
    }
    const aspect = (video.videoWidth || 16) / (video.videoHeight || 9);
    const frames = [];
    let stamp = 0;
    for (let t = 0; t < dur - 0.02; t += 1 / STEP_FPS) {
      await seek(video, t);
      const found = landmarker.detectForVideo(video, (stamp += 50));
      const lm = found.landmarks?.[0];
      if (lm) frames.push({ t, lm, pose: framePose(lm, aspect) });
      onProgress?.(Math.min(1, t / dur));
    }
    const metrics = view === "side" ? analyseSide(frames) : analyseFront(frames);
    return { metrics, aspect, duration: dur, ...packPoses(frames) };
  } finally {
    landmarker.close?.();
    URL.revokeObjectURL(url);
  }
}

// ---------- Anzeige ----------

function Row({ label, value, unit, range, hint }) {
  const bad = range && value != null && (value < range.lo || value > range.hi);
  return (
    <div className="fit-row cam-row" role="row">
      <span role="cell">{label}</span>
      <span role="cell"><span className={`chip ${value == null ? "chip-mute" : bad ? "chip-wet" : "chip-strong"}`}>{fmt(value)} {unit}</span></span>
      <span role="cell" className="muted small">{range ? `üblich ${range.lo} bis ${range.hi} ${unit}` : hint || ""}</span>
    </div>
  );
}

function Metrics({ metrics, view }) {
  if (!metrics || metrics.error) return <p className="error small">{metrics?.error}</p>;
  if (view === "side") {
    return (
      <div className="fit-table" role="table" aria-label="Messwerte Seitenansicht">
        <div className="fit-row fit-row-h cam-row" role="row"><span>Seitenansicht</span><span>gemessen</span><span>Einordnung</span></div>
        {["knee_bdc", "knee_min", "hip_min", "back", "elbow", "arm_torso", "cadence"].map((k) => (
          <Row key={k} label={RANGES[k].label} value={metrics[k]} unit={RANGES[k].unit} range={RANGES[k]} />
        ))}
        <Row label="Ausgewertete Umdrehungen" value={metrics.cycles} unit="" hint={`${metrics.frames} Bilder, Körperseite ${metrics.side === "l" ? "links" : "rechts"}`} />
      </div>
    );
  }
  return (
    <div className="fit-table" role="table" aria-label="Messwerte Frontansicht">
      <div className="fit-row fit-row-h cam-row" role="row"><span>Frontansicht</span><span>gemessen</span><span>Einordnung</span></div>
      <Row label="Kniespur links" value={metrics.knee_dev_l} unit="%" range={FRONT_RANGES.knee_dev_l} />
      <Row label="Kniespur rechts" value={metrics.knee_dev_r} unit="%" range={FRONT_RANGES.knee_dev_r} />
      <Row label="Beckenschaukeln" value={metrics.pelvis_range} unit="°" range={FRONT_RANGES.pelvis_range} />
      <Row label="Schulterschiefe" value={metrics.shoulder_tilt} unit="°" range={FRONT_RANGES.shoulder_tilt} />
      <p className="muted small" style={{ gridColumn: "1 / -1", margin: ".4rem 0 0" }}>
        Kniespur: Abweichung von der Linie Hüfte–Knöchel in Prozent der Beinlänge, plus heißt nach innen. Dafür gibt es keinen belastbaren Richtwert, die Grenze von 6 % ist eine Faustzahl.
      </p>
    </div>
  );
}

function Advice({ items }) {
  if (!items?.length) return null;
  return (
    <ul className="cam-advice">
      {items.map((a, i) => (
        <li key={i} className={`cam-tip cam-${a.level}`}>
          <strong>{a.title}</strong>
          <span>{a.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** Abspieler mit eingezeichneten Linien und Winkeln. */
const RATES = [0.25, 0.5, 0.75, 1];

export function Player({ src, times, poses, view, marks, label, duration }) {
  const video = useRef(null), canvas = useRef(null), raf = useRef(0);
  const [rate, setRate] = useState(0.5);
  const [lines, setLines] = useState(true);
  const [t, setT] = useState(0);
  const [dur, setDur] = useState(Number.isFinite(duration) && duration > 0 ? duration : 0);
  const [ratio, setRatio] = useState(16 / 9);
  const [playing, setPlaying] = useState(false);

  const paint = useCallback(() => {
    const v = video.current, c = canvas.current;
    if (!v || !c) return;
    drawPose(c, v, lines ? poseAt(times, poses, v.currentTime) : null, view);
    setT(v.currentTime);
  }, [times, poses, view, lines]);

  useEffect(() => { if (video.current) video.current.playbackRate = rate; }, [rate]);

  useEffect(() => {
    const loop = () => { paint(); raf.current = requestAnimationFrame(loop); };
    raf.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf.current);
  }, [paint]);

  const jump = (to) => { if (video.current) { video.current.currentTime = Math.max(0, Math.min(dur, to)); paint(); } };
  const toggle = () => {
    const v = video.current;
    if (!v) return;
    if (v.paused) { v.play().catch(() => {}); setPlaying(true); } else { v.pause(); setPlaying(false); }
  };

  return (
    <div className="cam-player">
      <div className="cam-view" style={{ aspectRatio: ratio }}>
        <video ref={video} src={src} muted playsInline loop
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            v.playbackRate = rate;                   // beim Laden eines anderen Videos geht das Tempo sonst verloren
            if (v.videoWidth) setRatio(v.videoWidth / v.videoHeight);
            if (Number.isFinite(v.duration) && v.duration > 0) { setDur(v.duration); return; }
            // Frisch aufgenommene Dateien tragen oft keine Dauer. Einmal ans Ende springen holt sie nach.
            if (Number.isFinite(duration) && duration > 0) { setDur(duration); return; }
            const done = () => {
              v.removeEventListener("seeked", done);
              setDur(Number.isFinite(v.duration) ? v.duration : 0);
              v.currentTime = 0;
            };
            v.addEventListener("seeked", done);
            try { v.currentTime = 1e6; } catch { /* dann eben ohne Zeitleiste */ }
          }}
          onPause={() => setPlaying(false)} onPlay={() => setPlaying(true)} onClick={toggle} />
        <canvas ref={canvas} />
        {label && <span className="cam-tag">{label}</span>}
      </div>
      <div className="cam-controls">
        <button type="button" className="btn small" onClick={toggle} aria-label={playing ? "Anhalten" : "Abspielen"}>{playing ? "❚❚" : "▶"}</button>
        <button type="button" className="btn small" onClick={() => jump(t - 1 / STEP_FPS)} aria-label="Ein Bild zurück">‹</button>
        <button type="button" className="btn small" onClick={() => jump(t + 1 / STEP_FPS)} aria-label="Ein Bild vor">›</button>
        <input type="range" min="0" max={dur || 1} step="0.02" value={t} aria-label="Zeitpunkt"
          onChange={(e) => { if (video.current) video.current.pause(); jump(Number(e.target.value)); }} />
        <span className="muted small cam-time">{t.toFixed(1)} s</span>
      </div>
      <div className="cam-controls cam-controls-2">
        <span className="muted small">Tempo</span>
        {RATES.map((r) => (
          <button key={r} type="button" className={`btn small${rate === r ? " primary" : ""}`} onClick={() => setRate(r)}>
            {String(r).replace("0.", ",").replace(",25", "0,25×").replace(",5", "0,5×").replace(",75", "0,75×").replace("1", "1×")}
          </button>
        ))}
        <label className="check cam-switch">
          <input type="checkbox" checked={lines} onChange={(e) => setLines(e.target.checked)} /> Linien
        </label>
      </div>
      {marks?.length > 0 && (
        <div className="chips">
          <span className="muted small">Größte Kniestreckung:</span>
          {marks.slice(0, 8).map((m, i) => <button key={i} type="button" className="chip chip-mute" onClick={() => { video.current?.pause(); jump(m); }}>{fmt(m)} s</button>)}
        </div>
      )}
    </div>
  );
}

/**
 * Eine Kameraansicht: Quelle wählen, Vorschau mit Skelett zeigen und den Strom nach oben melden.
 * Jede Ansicht hat ihre eigene Bühne, damit Seite und Front gleichzeitig laufen können.
 */
function Stage({ view, source, phoneStream, devices, taken, onPick, locked, onStream, lead }) {
  const video = useRef(null), canvas = useRef(null), raf = useRef(0), own = useRef(false), lm = useRef(null);
  const [ratio, setRatio] = useState(16 / 9);
  const [problem, setProblem] = useState("");
  const [info, setInfo] = useState(null);     // was die Kamera tatsächlich liefert
  const [mode, setMode] = useState("auto");
  const track = useRef(null);
  const cfg = VIEWS[view];

  useEffect(() => {
    let dead = false;
    let mine = null;
    setProblem("");
    (async () => {
      if (!source) { onStream(view, null); return; }
      try {
        const usePhone = source === PHONE;
        if (usePhone && !phoneStream) { setProblem("Das Handy ist nicht verbunden."); return; }
        // Nur die Breite wünschen und resizeMode "none": Sonst darf der Browser das Bild zuschneiden
        // und skalieren, um ein gewünschtes Format zu treffen, und die Kamera wirkt herangezoomt.
        const s = usePhone ? phoneStream
          : await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: source }, width: { ideal: 1280 }, resizeMode: "none" },
          });
        if (dead) { if (!usePhone) s.getTracks().forEach((t) => t.stop()); return; }
        own.current = !usePhone;
        mine = own.current ? s : null;
        onStream(view, s);
        const vt = s.getVideoTracks()[0];
        track.current = vt;
        if (vt && own.current) {
          // Manche Kameras liefern einen eingestellten Zoom mit. Wenn der Browser ihn hergibt, auf Weitwinkel stellen.
          try {
            const caps = vt.getCapabilities?.() || {};
            if (caps.zoom && vt.getSettings().zoom > caps.zoom.min) await vt.applyConstraints({ advanced: [{ zoom: caps.zoom.min }] });
          } catch { /* die meisten Kameras können das nicht */ }
        }
        if (vt) describe(vt);
        if (video.current) { video.current.srcObject = s; await video.current.play().catch(() => {}); }
        if (!lm.current) lm.current = await makeLandmarker();
        let stamp = 0, last = -1;
        const loop = () => {
          if (dead) return;
          const v = video.current;
          if (v && v.readyState >= 2 && v.currentTime !== last && lm.current) {
            last = v.currentTime;
            try {
              const found = lm.current.detectForVideo(v, (stamp += 40));
              if (canvas.current) drawPose(canvas.current, v, found.landmarks?.[0], view, { steady: true });
            } catch { /* einzelne Bilder dürfen ausfallen */ }
          }
          raf.current = requestAnimationFrame(loop);
        };
        raf.current = requestAnimationFrame(loop);
      } catch (e) {
        setProblem(e?.name === "NotReadableError"
          ? "Diese Kamera ist belegt. Schließe andere Programme, die sie nutzen."
          : e?.message || "Die Kamera lässt sich nicht öffnen.");
      }
    })();
    return () => {
      dead = true;
      cancelAnimationFrame(raf.current);
      mine?.getTracks().forEach((t) => t.stop());
      lm.current?.close?.(); lm.current = null;
      onStream(view, null);
    };
  }, [source, phoneStream]); // eslint-disable-line react-hooks/exhaustive-deps

  function describe(vt) {
    const st = vt.getSettings?.() || {};
    const caps = vt.getCapabilities?.() || {};
    setInfo({ w: st.width, h: st.height, maxW: caps.width?.max, maxH: caps.height?.max, label: vt.label || "" });
  }

  /** Aufnahmemodus wechseln, falls die Kamera das Bild beschneidet. */
  async function setResolution(value) {
    setMode(value);
    const vt = track.current;
    if (!vt || !own.current) return;
    try {
      if (value === "auto") await vt.applyConstraints({ width: { ideal: 1280 }, resizeMode: "none" });
      else {
        const [w, h] = value.split("x").map(Number);
        await vt.applyConstraints({ width: { exact: w }, height: { exact: h }, resizeMode: "none" });
      }
      describe(vt);
    } catch {
      setProblem("Diesen Modus kann die Kamera nicht. Nimm einen anderen.");
    }
  }

  const options = devices.filter((d) => d.deviceId === source || !taken.includes(d.deviceId));
  return (
    <div className="cam-stage">
      <label className="cam-pick">{cfg.name}
        <select value={source || ""} onChange={(e) => onPick(view, e.target.value)} disabled={locked}>
          <option value="">aus</option>
          {options.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Kamera ${i + 1}`}</option>)}
          {phoneStream && (source === PHONE || !taken.includes(PHONE)) && <option value={PHONE}>Handy</option>}
        </select>
      </label>
      {source ? (
        <>
          <div className="cam-view" style={{ aspectRatio: ratio }}>
            <video ref={video} muted playsInline
              onLoadedMetadata={(e) => e.currentTarget.videoWidth && setRatio(e.currentTarget.videoWidth / e.currentTarget.videoHeight)} />
            <canvas ref={canvas} />
            <span className="cam-tag">{cfg.name}</span>
            {lead > 0 && <span className="cam-lead" aria-hidden="true">{lead}</span>}
          </div>
          {source !== PHONE && (
            <label className="cam-pick cam-res">Aufnahmemodus
              <select value={mode} onChange={(e) => setResolution(e.target.value)} disabled={locked}>
                {MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
          )}
          <p className="muted small">
            {cfg.how}
            {info?.w ? ` Kamera liefert ${info.w} × ${info.h}${info.maxW && info.maxW !== info.w ? ` (kann bis ${info.maxW} × ${info.maxH})` : ""}${info.label ? `, ${info.label}` : ""}.` : ""}
            {info?.w && info.maxW && info.maxH && Math.abs(info.w / info.h - info.maxW / info.maxH) > 0.05
              ? " Das Format weicht vom größten Modus der Kamera ab; dann schneidet sie zu. Probiere einen anderen Aufnahmemodus." : ""}
          </p>
          {source !== PHONE && (
            <p className="muted small">
              Wirkt das Bild zu nah? Unter macOS beschneiden „Mittelpunkt“ (Center Stage) und die iPhone-Kamera (Continuity)
              das Bild selbsttätig. Beides schaltest du im Kontrollzentrum unter „Video-Effekte“ aus, während die Kamera läuft.
              Prüfe auch am Kameranamen oben, ob wirklich die eingebaute Kamera genommen wird.
            </p>
          )}
        </>
      ) : <p className="muted small">Keine Kamera gewählt. {cfg.how}</p>}
      {problem && <p className="error small">{problem}</p>}
    </div>
  );
}

// ---------- Hauptteil ----------

export default function FitCamera({ bike, fitting, body = {} }) {
  const [stage, setStage] = useState("idle");      // idle | setup | record | analyse | review
  const [error, setError] = useState("");
  const [devices, setDevices] = useState([]);
  const [sources, setSources] = useState({ side: "", front: "" });   // Kamera je Ansicht, leer = aus
  const [left, setLeft] = useState(CAPTURE_S);
  const [leadS, setLeadS] = useState(() => {        // Vorlauf, damit man noch aufs Rad kommt
    try { const v = Number(localStorage.getItem("bh-fit-lead")); return LEADS.includes(v) ? v : 10; } catch { return 10; }
  });
  const [count, setCount] = useState(0);            // laufender Vorlauf
  const [lenS, setLenS] = useState(() => {          // Dauer der Aufnahme
    try { const v = Number(localStorage.getItem("bh-fit-len")); return LENGTHS.includes(v) ? v : CAPTURE_S; } catch { return CAPTURE_S; }
  });
  const [sound, setSound] = useState(() => { try { return localStorage.getItem("bh-fit-sound") !== "0"; } catch { return true; } });
  const [watch, setWatch] = useState(null);         // gespeicherte Aufnahme, die gerade angesehen wird
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState({});        // { side: {metrics, blob, url, times, poses}, front: {...} }
  const [shown, setShown] = useState("side");
  const [clips, setClips] = useState([]);
  const [saved, setSaved] = useState([]);
  const [compare, setCompare] = useState([]);      // bis zu zwei Kennungen aus dem Zwischenspeicher
  const [busy, setBusy] = useState(false);

  const [phone, setPhone] = useState({ stream: null, code: null, status: "off", error: "" });
  const urls = useRef([]);
  const sig = useRef(null), peer = useRef(null);
  const streams = useRef({});       // laufende Ströme je Ansicht, von den Bühnen gemeldet
  const recorders = useRef([]);
  const abort = useRef(false);      // Vorlauf abgebrochen
  const [ready, setReady] = useState({});    // welche Ansicht liefert gerade ein Bild (für Knopf und Aufnahme)
  const onStream = useCallback((view, s) => {
    streams.current[view] = s;
    setReady((p) => (!!p[view] === !!s ? p : { ...p, [view]: !!s }));
  }, []);

  const loadHistory = useCallback(async () => {
    api.get(`/bikes/${bike.id}/fit-captures`).then(setSaved).catch(() => {});
    listClips(bike.id).then(setClips).catch(() => {});
  }, [bike.id]);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  const release = useCallback(() => {
    peer.current?.close(); peer.current = null;
    sig.current?.close(); sig.current = null;
    for (const r of recorders.current) { try { r.state === "recording" && r.stop(); } catch { /* egal */ } }
    recorders.current = [];
    setSources({ side: "", front: "" });   // die Bühnen räumen ihre eigenen Kameras selbst ab
  }, []);
  useEffect(() => () => { release(); urls.current.forEach(URL.revokeObjectURL); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const secure = typeof window !== "undefined" && window.isSecureContext && navigator.mediaDevices?.getUserMedia;

  async function findCameras() {
    setError(""); setBusy(true);
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ video: true });
      probe.getTracks().forEach((t) => t.stop());
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
      if (!cams.length) throw new Error("Es wurde keine Kamera gefunden.");
      setDevices(cams);
      setSources((p) => (p.side || p.front ? p : { side: cams[0].deviceId, front: cams[1]?.deviceId || "" }));
      setStage("setup");
    } catch (e) {
      setError(e?.name === "NotAllowedError"
        ? "Der Zugriff auf die Kamera wurde abgelehnt. Erlaube ihn in der Adressleiste des Browsers und versuche es noch einmal."
        : e?.message || "Die Kamera lässt sich nicht öffnen.");
    } finally { setBusy(false); }
  }

  const dropPhone = useCallback(() => {
    peer.current?.close(); peer.current = null;
    sig.current?.close(); sig.current = null;
    setPhone({ stream: null, code: null, status: "off", error: "" });
    setSources((p) => ({ side: p.side === PHONE ? "" : p.side, front: p.front === PHONE ? "" : p.front }));
  }, []);

  /** Kopplung starten: Der Server vermittelt nur, das Bild läuft direkt vom Handy zum Laptop. */
  async function linkPhone() {
    setPhone((p) => ({ ...p, status: "linking", error: "" }));
    try {
      const link = await api.post("/fit/link", {});
      markOwnLink(link.code);           // damit dieses Gerät sich nicht selbst zur Kamera einlädt
      const { iceServers, sameNetworkOnly } = await iceConfig();
      const s = openSignal(link.code, "host", {
        onMessage: (m) => peer.current?.handle(m).catch(() => {}),
        onClose: (e) => setPhone((p) => ({ ...p, error: CLOSE_TEXT[e.code] || p.error })),
        onError: () => setPhone((p) => ({ ...p, error: "Der Server ist nicht erreichbar." })),
      });
      sig.current = s;
      peer.current = connectPeer({
        role: "host", signal: s, iceServers,
        onStream: (ms) => {
          setPhone((p) => ({ ...p, stream: ms, status: "live" }));
          // Das Handy steht meist vorn; ist die Front noch frei, kommt es dorthin
          setSources((p) => (p.front ? (p.side ? p : { ...p, side: PHONE }) : { ...p, front: PHONE }));
        },
        onState: (st) => setPhone((p) => ({
          ...p,
          status: st === "connected" ? "live" : st === "failed" ? "failed" : p.status,
          error: st === "failed" ? "Die Geräte haben sich nicht gefunden. Hängen Laptop und Handy im selben Netz?" : p.error,
        })),
      });
      setPhone((p) => ({ ...p, code: link.code, status: "waiting", lan: sameNetworkOnly }));
    } catch (e) {
      setPhone((p) => ({ ...p, status: "off", error: e.message }));
    }
  }

  function pickMime() {
    const list = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];
    return list.find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || "";
  }

  /** Nimmt alle belegten Ansichten gleichzeitig auf und wertet sie danach nacheinander aus. */
  async function record() {
    const active = Object.keys(VIEWS).filter((v) => sources[v] && streams.current[v]);
    if (!active.length) { setError("Wähle mindestens eine Kamera aus."); return; }
    if (!window.MediaRecorder) { setError("Dieser Browser kann kein Video aufnehmen."); return; }
    setError("");
    if (leadS > 0) {                 // Vorlauf: Zeit, aufs Rad zu steigen und in Tritt zu kommen
      setStage("lead"); abort.current = false;
      for (let n = leadS; n > 0; n--) {
        setCount(n);
        if (sound && n <= 3) SOUNDS.tick();
        await new Promise((r) => setTimeout(r, 1000));
        if (abort.current) { setCount(0); setStage("setup"); return; }
      }
      setCount(0);
    }
    if (sound) SOUNDS.start();
    setStage("record"); setLeft(lenS);
    const mimeType = pickMime();
    const running = active.map((v) => {
      const chunks = [];
      const rec = new MediaRecorder(streams.current[v], mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : undefined);
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      const done = new Promise((res) => { rec.onstop = () => res(new Blob(chunks, { type: mimeType || "video/webm" })); });
      rec.start(250);
      return { view: v, rec, done };
    });
    recorders.current = running.map((r) => r.rec);
    const t0 = Date.now();
    const tick = setInterval(() => setLeft(Math.max(0, Math.ceil(lenS - (Date.now() - t0) / 1000))), 200);
    await new Promise((r) => setTimeout(r, lenS * 1000));
    clearInterval(tick);
    if (sound) SOUNDS.stop();
    for (const r of running) { try { r.rec.stop(); } catch { /* war schon aus */ } }
    recorders.current = [];
    // Erst alle Aufnahmen abholen, dann umschalten: Beim Wechsel der Anzeige gehen die Kameras aus.
    const takes = [];
    for (const r of running) takes.push({ view: r.view, blob: await r.done });

    setStage("analyse"); setProgress(0);
    const trouble = [];
    for (const [i, r] of takes.entries()) {
      const url = URL.createObjectURL(r.blob);
      urls.current.push(url);
      let out = {};
      try {
        // Die Aufnahme wird auch dann behalten, wenn die Auswertung scheitert: ansehen kann man sie trotzdem.
        out = await analyseClip(r.blob, r.view, (p) => setProgress((i + p) / takes.length));
        if (out.metrics?.error) trouble.push(`${VIEWS[r.view].name}: ${out.metrics.error}`);
      } catch (e) {
        trouble.push(`${VIEWS[r.view].name}: Die Auswertung ist fehlgeschlagen (${e?.message || "unbekannter Fehler"}). Die Aufnahme kannst du trotzdem ansehen.`);
      }
      if (!r.blob.size) trouble.push(`${VIEWS[r.view].name}: Die Aufnahme ist leer geblieben.`);
      setResult((prev) => {
        if (prev[r.view]?.url) URL.revokeObjectURL(prev[r.view].url);
        return { ...prev, [r.view]: { ...out, blob: r.blob, url, view: r.view, seconds: out.duration || lenS } };
      });
    }
    setShown(takes[0].view);
    setStage("review");
    setError(trouble.join(" "));
  }

  const metrics = Object.fromEntries(Object.entries(result).map(([k, r]) => [k, r.metrics]));
  const tips = Object.keys(metrics).length ? advise(metrics, fitting, body) : [];

  async function saveMeasurement() {
    const payload = forServer(metrics);
    if (!Object.keys(payload).length) { setError("Es gibt keine gültigen Messwerte zum Speichern."); return; }
    setBusy(true);
    try {
      await api.post(`/bikes/${bike.id}/fit-captures`, { metrics: payload });
      toast("Messung gespeichert.");
      await loadHistory();
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }

  async function keepClip(v) {
    const r = result[v];
    if (!r) return;
    setBusy(true);
    try {
      await saveClip({ bikeId: bike.id, view: v, blob: r.blob, metrics: r.metrics, times: r.times, poses: r.poses });
      toast(`Video behalten. Es bleibt in diesem Browser, höchstens ${MAX_PER_BIKE} Aufnahmen je Rad.`);
      await loadHistory();
    } catch (e) { setError(e.message || "Das Video ließ sich nicht zwischenspeichern."); } finally { setBusy(false); }
  }

  /** Gespeicherte Aufnahme holen und im Abspieler zeigen, mit Tempo, Einzelbildern und Linienschalter. */
  async function openClip(c) {
    setError("");
    try {
      const full = await loadClip(c.id);
      if (!full?.blob) { setError("Diese Aufnahme ist nicht mehr da."); return; }
      setWatch((prev) => {
        if (prev?.url) URL.revokeObjectURL(prev.url);
        return { ...full, url: URL.createObjectURL(full.blob) };
      });
    } catch (e) { setError(e?.message || "Die Aufnahme ließ sich nicht öffnen."); }
  }

  function closeWatch() {
    setWatch((prev) => { if (prev?.url) URL.revokeObjectURL(prev.url); return null; });
  }

  async function removeClip(c) {
    if (!await confirmDialog(`Die Aufnahme vom ${fmtDateTime(c.at)} löschen?`)) return;
    await deleteClip(c.id);
    if (watch?.id === c.id) closeWatch();
    setCompare((p) => p.filter((x) => x !== c.id));
    await loadHistory();
  }

  async function removeSaved(c) {
    if (!await confirmDialog(`Die Messung vom ${fmtDateTime(c.at)} löschen?`)) return;
    await api.del(`/fit-captures/${c.id}`);
    await loadHistory();
  }

  function close() {
    release();
    urls.current.forEach(URL.revokeObjectURL);
    urls.current = [];
    setResult({}); setStage("idle"); setError("");
  }

  const shots = Object.keys(result);
  const picked = Object.keys(VIEWS).filter((v) => sources[v] && ready[v]);

  return (
    <div className="cam-panel">
      <h3>Kameraanalyse <span className="chip chip-mute">Beta</span></h3>
      <p className="muted small">
        Die Kamera sieht dich auf dem Rad (Rolle oder Trainer) und misst die Winkel deiner Sitzposition. Seite und Front
        kannst du gleichzeitig aufnehmen, zum Beispiel Laptop von der Seite und Handy von vorn. Hast du nur eine Kamera,
        nimmst du nacheinander auf. Erkennung und Auswertung laufen nur in deinem Browser, es wird kein Bild hochgeladen.
        Videos bleiben auf Wunsch in diesem Browser, zum Vergleich vorher und nachher.
      </p>

      {!secure && <p className="error small">Der Browser gibt die Kamera nur über HTTPS frei (oder auf localhost). Öffne BikeHelper über die https-Adresse.</p>}
      {secure && stage === "idle" && <div className="actions"><button className="btn primary" onClick={findCameras} disabled={busy}>Kameraanalyse starten</button></div>}

      {(stage === "setup" || stage === "record" || stage === "lead") && (
        <>
          <div className="cam-phone">
            {phone.status === "off" && (
              <button type="button" className="btn small" onClick={linkPhone} disabled={stage !== "setup"}>Handy als zweite Kamera</button>
            )}
            {phone.status === "linking" && <span className="muted small">Kopplung wird vorbereitet …</span>}
            {phone.code && phone.status !== "live" && (
              <div className="cam-pairing">
                <p className="small">
                  Öffne BikeHelper auf dem Handy. Der Hinweis „Kamera senden“ erscheint dort von selbst, sonst unter
                  <strong> Zweitkamera</strong> mit dem Code <strong className="cam-code">{phone.code}</strong>
                </p>
                {phone.lan && <p className="muted small">Beide Geräte müssen im selben Netz sein (gleiches WLAN). Für getrennte Netze trägt der Administrator einen STUN- und TURN-Server ein.</p>}
              </div>
            )}
            {phone.status === "live" && (
              <span className="chips">
                <span className="chip chip-strong">Handy verbunden</span>
                <button type="button" className="link small" onClick={dropPhone} disabled={stage !== "setup"}>trennen</button>
              </span>
            )}
            {phone.error && <span className="error small">{phone.error}</span>}
          </div>

          <div className="cam-grid">
            {Object.keys(VIEWS).map((v) => (
              <Stage key={v} view={v} source={sources[v]} phoneStream={phone.stream} devices={devices}
                taken={Object.entries(sources).filter(([k]) => k !== v).map(([, x]) => x).filter(Boolean)}
                locked={stage !== "setup"} lead={count} onPick={(k, id) => setSources((p) => ({ ...p, [k]: id }))} onStream={onStream} />
            ))}
          </div>

          <div className="actions cam-start">
            <button className="btn primary" onClick={record} disabled={stage !== "setup" || !picked.length}>
              {stage === "lead" ? `Startet in ${count} s …`
                : stage === "record" ? `Aufnahme läuft … noch ${left} s`
                : picked.length > 1 ? `Beide Ansichten aufnehmen (${lenS} s)`
                : picked.length === 1 ? `${VIEWS[picked[0]].name} aufnehmen (${lenS} s)` : "Keine Kamera gewählt"}
            </button>
            {stage === "lead" && <button className="btn" onClick={() => { abort.current = true; }}>Abbrechen</button>}
            <label className="cam-pick cam-lead-pick">Dauer
              <select value={lenS} disabled={stage !== "setup"}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setLenS(v); setLeft(v);
                  try { localStorage.setItem("bh-fit-len", String(v)); } catch { /* ohne Speicher */ }
                }}>
                {LENGTHS.map((v) => <option key={v} value={v}>{v} s</option>)}
              </select>
            </label>
            <label className="check cam-switch">
              <input type="checkbox" checked={sound} disabled={stage !== "setup"}
                onChange={(e) => {
                  setSound(e.target.checked);
                  try { localStorage.setItem("bh-fit-sound", e.target.checked ? "1" : "0"); } catch { /* ohne Speicher */ }
                }} /> Ton
            </label>
            <label className="cam-pick cam-lead-pick">Vorlauf
              <select value={leadS} disabled={stage !== "setup"}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setLeadS(v);
                  try { localStorage.setItem("bh-fit-lead", String(v)); } catch { /* ohne Speicher */ }
                }}>
                {LEADS.map((v) => <option key={v} value={v}>{v === 0 ? "keiner" : `${v} s`}</option>)}
              </select>
            </label>
            {shots.length > 0 && stage === "setup" && <button className="btn" onClick={() => setStage("review")}>Zur Auswertung</button>}
            <button className="btn" onClick={close} disabled={stage !== "setup"}>Kamera schließen</button>
          </div>
          <p className="muted small">
            {picked.length > 1
              ? "Beide Kameras nehmen gleichzeitig auf, danach wird eine nach der anderen ausgewertet."
              : "Hast du nur eine Kamera, nimm erst die Seite auf, stelle sie dann um und nimm die Front auf."}
            {" "}Der Vorlauf gibt dir Zeit, aufs Rad zu steigen und in Tritt zu kommen; er zählt groß im Bild herunter.
            Trete gleichmäßig in deiner gewohnten Haltung, am besten mit 80 bis 90 Umdrehungen. Die Linien im Bild zeigen, was erkannt wird.
          </p>
        </>
      )}

      {stage === "analyse" && (
        <div className="cam-progress">
          <p className="muted small">Die Aufnahme wird Bild für Bild ausgewertet … {pct(progress)}</p>
          <progress value={progress} max="1" />
        </div>
      )}

      {error && <p className="error small" role="alert">{error}</p>}

      {stage === "review" && shots.length > 0 && (
        <div className="cam-review">
          {shots.length > 1 && (
            <div className="seg">
              {shots.map((k) => (
                <button key={k} type="button" className={`btn small${shown === k ? " primary" : ""}`} onClick={() => setShown(k)}>{VIEWS[k].name}</button>
              ))}
            </div>
          )}
          {result[shown] && (
            <Player src={result[shown].url} times={result[shown].times} poses={result[shown].poses} view={shown}
              marks={result[shown].metrics?.marks} label={VIEWS[shown].name} duration={result[shown].seconds} />
          )}
          <Metrics metrics={result[shown]?.metrics} view={shown} />
          <h4>Was du daraus machen kannst</h4>
          <Advice items={tips} />
          <p className="muted small">
            Die Aufnahme ist nur bis zum Schließen da. „Video behalten“ legt sie in diesem Browser ab, dann kannst du sie
            unten unter „Gespeichertes“ jederzeit wieder ansehen und mit einer späteren vergleichen.
          </p>
          <p className="muted small">
            Die Vorschläge rechnen mit etwa 5 Grad Kniewinkel je Zentimeter Sattelhöhe und sind auf einen Zentimeter begrenzt.
            Ändere immer nur eine Sache und fahre sie ein paar Ausfahrten, bevor du weitermisst. Bei Schmerzen ist ein Fitter
            oder Arzt die richtige Adresse, nicht diese Rechnung.
          </p>
          <div className="actions">
            <button className="btn primary" onClick={saveMeasurement} disabled={busy}>Messwerte speichern</button>
            <button className="btn" onClick={() => keepClip(shown)} disabled={busy}>Video behalten</button>
            <button className="btn" onClick={() => setStage("setup")}>Weitere Aufnahme</button>
            <button className="btn" onClick={close}>Fertig</button>
          </div>
        </div>
      )}

      {(clips.length > 0 || saved.length > 0) && (
        <details className="cam-history">
          <summary>Gespeichertes ({saved.length} Messungen, {clips.length} Videos)</summary>
          {clips.length > 0 && (
            <>
              <p className="muted small">
                Videos liegen nur in diesem Browser. „Ansehen“ zeigt eine Aufnahme im Abspieler, mit Zeitlupe, Einzelbildern
                und abschaltbaren Linien. Hakst du zwei an, laufen sie nebeneinander für den Vergleich vorher und nachher.
              </p>
              <ul className="cam-clips">
                {clips.map((c) => (
                  <li key={c.id}>
                    <label>
                      <input type="checkbox" checked={compare.includes(c.id)}
                        onChange={(e) => setCompare((p) => (e.target.checked ? [...p, c.id].slice(-2) : p.filter((x) => x !== c.id)))} />
                      {fmtDateTime(c.at)} · {VIEWS[c.view]?.short || c.view} · {Math.round(c.bytes / 1e5) / 10} MB
                    </label>
                    <span className="cam-clip-acts">
                      <button className="btn small" onClick={() => openClip(c)}>Ansehen</button>
                      <button className="link small danger" onClick={() => removeClip(c)}>Löschen</button>
                    </span>
                  </li>
                ))}
              </ul>
              {watch && (
                <div className="cam-watch">
                  <div className="fit-card-top">
                    <strong>{fmtDateTime(watch.at)} · {VIEWS[watch.view]?.name || watch.view}</strong>
                    <button className="link small" onClick={closeWatch}>schließen</button>
                  </div>
                  <Player src={watch.url} times={watch.times} poses={watch.poses} view={watch.view}
                    marks={watch.metrics?.marks} label={VIEWS[watch.view]?.name} duration={watch.metrics?.seconds} />
                  <Metrics metrics={watch.metrics} view={watch.view} />
                </div>
              )}
              {compare.length === 2 && <CompareClips ids={compare} />}
            </>
          )}
          {saved.map((c) => (
            <div key={c.id} className="cam-hist-item">
              <div className="fit-card-top">
                <strong>{fmtDateTime(c.at)}</strong>
                <span className="rule-actions"><button className="link small danger" onClick={() => removeSaved(c)}>Löschen</button></span>
              </div>
              {Object.entries(c.metrics || {}).map(([v, m]) => <Metrics key={v} metrics={m} view={v} />)}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

/** Zwei zwischengespeicherte Aufnahmen nebeneinander, mit den Unterschieden. */
function CompareClips({ ids }) {
  const [pair, setPair] = useState(null);
  useEffect(() => {
    let dead = false;
    const urls = [];
    (async () => {
      const loaded = await Promise.all(ids.map(loadClip));
      if (dead || loaded.some((x) => !x)) return;
      const withUrl = loaded.map((c) => { const url = URL.createObjectURL(c.blob); urls.push(url); return { ...c, url }; });
      withUrl.sort((a, b) => (a.at < b.at ? -1 : 1));
      setPair(withUrl);
    })();
    return () => { dead = true; urls.forEach(URL.revokeObjectURL); setPair(null); };
  }, [ids.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!pair) return <p className="muted small">Aufnahmen werden geladen …</p>;
  const [a, b] = pair;
  const keys = a.view === b.view && a.view === "side"
    ? ["knee_bdc", "knee_min", "hip_min", "back", "elbow", "cadence"]
    : a.view === b.view ? ["knee_dev_l", "knee_dev_r", "pelvis_range", "shoulder_tilt"] : [];
  const R = a.view === "side" ? RANGES : FRONT_RANGES;
  return (
    <div className="cam-compare">
      <div className="cam-compare-grid">
        {pair.map((c, i) => (
          <Player key={c.id} src={c.url} times={c.times} poses={c.poses} view={c.view}
            marks={c.metrics?.marks} label={`${i === 0 ? "vorher" : "nachher"} · ${fmtDateTime(c.at)}`} />
        ))}
      </div>
      {keys.length > 0 ? (
        <div className="fit-table" role="table" aria-label="Unterschied">
          <div className="fit-row fit-row-h cam-row" role="row"><span>Messwert</span><span>vorher → nachher</span><span>Änderung</span></div>
          {keys.map((k) => {
            const x = a.metrics?.[k], y = b.metrics?.[k];
            if (x == null && y == null) return null;
            return (
              <div key={k} className="fit-row cam-row" role="row">
                <span>{R[k]?.label || k}</span>
                <span>{fmt(x)} → <strong>{fmt(y)}</strong> {R[k]?.unit}</span>
                <span>{x != null && y != null && <span className="chip chip-wet">{y - x > 0 ? "+" : y - x < 0 ? "−" : "±"}{fmt(Math.abs(y - x))} {R[k]?.unit}</span>}</span>
              </div>
            );
          })}
        </div>
      ) : <p className="muted small">Für einen Vergleich der Zahlen müssen beide Aufnahmen dieselbe Ansicht zeigen.</p>}
    </div>
  );
}
