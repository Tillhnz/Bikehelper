import { Fragment, useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { BIKE_TYPES, CATEGORIES, CHAIN_LUBES, api, fmtDate, fmtKm, fmtNum, nowTime, safeUrl, toTime, today } from "../api.js";
import BikeFields, { bikePayload } from "../components/BikeFields.jsx";
import ChainMeasure from "../components/ChainMeasure.jsx";
import BikeIllustration from "../components/BikeIllustration.jsx";
import TireSets from "../components/TireSets.jsx";
import { EmptyState, Gauge, Odometer, StatusPill } from "../components/ui.jsx";
import { confirmDialog, Loading, toast } from "../components/feedback.jsx";
import CheckGuide from "../components/CheckGuide.jsx";
import FitCamera from "../components/FitCamera.jsx";
import FitDiagram from "../components/FitDiagram.jsx";
import FitModel3D from "../components/FitModel3D.jsx";

function ruleIntervalText(r) {
  return [r.interval_km && `${fmtKm(r.interval_km)} km`, r.interval_months && `${r.interval_months} Monate`]
    .filter(Boolean).join(" oder ");
}

function ComponentForm({ bikeId, catalog, onCreated, onCancel }) {
  const [form, setForm] = useState({
    category: "chain", name: "", brand: "", installed_at: "", start_km: 0, withRules: true,
  });
  const [error, setError] = useState("");
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const template = catalog?.components?.[form.category];

  async function submit(e) {
    e.preventDefault();
    setError("");
    try {
      const comp = await api.post("/components", {
        bike_id: bikeId,
        category: form.category,
        name: form.name,
        brand: form.brand || null,
        installed_at: form.installed_at || null,
        start_km: Number(form.start_km) || 0,
      });
      if (form.withRules && template) {
        for (const r of template.rules) {
          await api.post(`/components/${comp.id}/rules`, {
            label: r.label, interval_km: r.interval_km, interval_months: r.interval_months,
            wet_factor: r.wet_factor, hint: r.hint || null,
          });
        }
      }
      onCreated();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <form className="panel form-grid" onSubmit={submit}>
      <h2 className="span-all">Neue Komponente</h2>
      <label>
        Kategorie
        <select value={form.category} onChange={set("category")}>
          {Object.entries(CATEGORIES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      <label>
        Bezeichnung
        <input value={form.name} onChange={set("name")} placeholder="z. B. KMC X11 oder Continental GP5000" required autoFocus />
      </label>
      <label>
        Marke
        <input value={form.brand} onChange={set("brand")} />
      </label>
      <label>
        Eingebaut am
        <input type="date" value={form.installed_at} onChange={set("installed_at")} />
        <span className="hint">Leer lassen, dann gilt das Kaufdatum des Rades.</span>
      </label>
      <label>
        Kilometer vor dem Einbau
        <input type="number" min="0" step="1" value={form.start_km} onChange={set("start_km")} />
        <span className="hint">Nur bei gebrauchten Teilen, sonst 0.</span>
      </label>
      {template && (
        <label className="check span-all">
          <input
            type="checkbox"
            checked={form.withRules}
            onChange={(e) => setForm({ ...form, withRules: e.target.checked })}
          />
          Standard-Wartungsregeln anlegen: {template.rules.map((r) => `${r.label} (${ruleIntervalText(r)})`).join("; ")}
        </label>
      )}
      {error && <p className="error span-all" role="alert">{error}</p>}
      <div className="actions span-all">
        <button className="btn primary">Komponente speichern</button>
        <button type="button" className="btn" onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  );
}

const CHECK_RESULT = { good: "okay", watch: "im Auge behalten", replace: "austauschen oder warten" };
const CHECK_OPTIONS = [
  ["good", "Völlig okay", "Keine Auffälligkeiten. Das Intervall startet ab heute neu."],
  ["watch", "Im Auge behalten", "Noch fahrbar, aber mittelfristig beobachten. Das Intervall startet neu, wird aber halbiert."],
  ["replace", "Schlecht, austauschen oder warten", "Das Teil muss ersetzt oder gewartet werden. Die Regel wird sofort als fällig markiert."],
];

/** Sichtprüfung einer Komponente mit drei Ergebnissen. Wirkt auf die Wechselregeln, setzt aber keine Wartung zurück. */
function VisualCheck({ comp, logs, disabled, onSaved }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ result: "good", performed_at: today(), note: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const last = logs.find((l) => l.rule_id == null && l.result);

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.post(`/components/${comp.id}/inspections`, { performed_at: form.performed_at, result: form.result, note: form.note || null });
      setOpen(false);
      setForm({ result: "good", performed_at: today(), note: "" });
      toast("Zustand eingetragen.");
      await onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="visual-check">
      <div className="visual-check-head">
        <span className="muted small">
          {last ? `Zustand geprüft am ${fmtDate(last.performed_at)}: ${CHECK_RESULT[last.result]}` : "Zustand noch nicht geprüft."}
        </span>
        {!disabled && !open && <button className="link small" onClick={() => setOpen(true)}>Zustand prüfen</button>}
      </div>
      {open && (
        <form className="visual-check-form" onSubmit={save}>
          <fieldset>
            <legend>Wie sieht das Teil aus?</legend>
            {CHECK_OPTIONS.map(([key, title, text]) => (
              <label key={key} className={`check-option check-${key} ${form.result === key ? "on" : ""}`}>
                <input type="radio" name={`vc-${comp.id}`} value={key} checked={form.result === key} onChange={() => setForm({ ...form, result: key })} />
                <span><strong>{title}</strong><br /><span className="muted small">{text}</span></span>
              </label>
            ))}
          </fieldset>
          <div className="inline-form" style={{ marginTop: ".6rem" }}>
            <label>Datum<input type="date" value={form.performed_at} onChange={(e) => setForm({ ...form, performed_at: e.target.value })} required /></label>
            <label className="grow">Notiz<input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="optional" /></label>
            <button className="btn primary" disabled={busy}>Eintragen</button>
            <button type="button" className="btn" onClick={() => setOpen(false)}>Abbrechen</button>
          </div>
          <p className="muted small">Die Wirkung gilt für die Wechselregeln dieser Komponente und endet mit der nächsten Wartung oder dem Wechsel. Zähler werden nicht zurückgesetzt.</p>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

const RULE_KINDS = {
  service: { key: "service", name: "Warten", title: "Schmieren, reinigen oder einstellen. Danach tippst du auf Gewartet." },
  check: { key: "check", name: "Prüfen", title: "Ansehen oder messen. Danach tippst du auf Geprüft." },
  replace: { key: "replace", name: "Tauschen", title: "Verschleißteil: Das Intervall ist der Tauschzeitpunkt. Mit Zustand prüfen kannst du ihn verschieben oder vorziehen." },
};

const DRIVER_TEXT = {
  km: "die gefahrene Strecke",
  time: "die vergangene Zeit",
  measure: "die Kettenmessung",
  assessment: "die letzte Prüfung",
  visual: "die Sichtprüfung",
};

function WearInfo({ rule, onClose }) {
  const b = rule.breakdown;
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  if (!b) return null;
  const pct = (km) => (b.interval_km ? Math.round((km / b.interval_km) * 100) : null);
  const rows = [
    { label: "Gefahrene Strecke", km: b.km, note: `${fmtKm(b.km)} km` },
    b.start_km > 0 && { label: "Vorlaufleistung (gebrauchtes Teil)", km: b.start_km, note: `${fmtKm(b.start_km)} km` },
    b.ride_wet > 0.05 && { label: "Regen und nasse Straße", km: b.ride_wet, note: `${fmtKm(b.wet_ride_km)} km bei Nässe, zählen ×${fmtNum(b.wet_factor)}` },
    b.damp > 0.05 && { label: "Nebel und feuchte Luft", km: b.damp, note: "teilweise wie Regen" },
    b.stand > 0.05 && { label: "Rad stand im Freien", km: b.stand, note: "Arbeitsplatz" },
    b.wash > 0.05 && { label: "Nass geputzt", km: b.wash, note: "Wasser an Kette und Lagern" },
  ].filter(Boolean);
  const total = Math.round(rule.progress * 100);
  return (
    <div className="wear-pop" role="dialog" aria-label={`Zusammensetzung der Abnutzung: ${rule.label}`}>
      <div className="wear-pop-head">
        <strong>So setzt sich {total} % zusammen</strong>
        <button type="button" className="link small" onClick={onClose} aria-label="Schließen">Schließen</button>
      </div>
      {b.driver && <p className="muted small">Bestimmt wird der Wert durch {DRIVER_TEXT[b.driver] || "die Strecke"}.</p>}
      {b.soak === false && <p className="muted small">Stehen im Freien und Nass-Putzen zählen bei diesem Teil nicht mit: Es nutzt sich beim Fahren ab, nicht beim Herumstehen.</p>}
      <ul className="wear-parts">
        {rows.map((r) => (
          <li key={r.label}>
            <span>{r.label}<span className="muted small"> · {r.note}</span></span>
            <strong>{r.km > 0 && b.interval_km ? `${r.label === "Gefahrene Strecke" || r.label.startsWith("Vorlauf") ? "" : "+"}${pct(r.km)} %` : "–"}</strong>
          </li>
        ))}
        {b.interval_months && (
          <li>
            <span>Zeit<span className="muted small"> · {fmtNum(rule.months_since)} von {b.interval_months} Monaten</span></span>
            <strong>{Math.round((rule.months_since / b.interval_months) * 100)} %</strong>
          </li>
        )}
        {rule.measure && (
          <li>
            <span>Kettenmessung<span className="muted small"> · {fmtNum(rule.measure.wear_pct)} % Längung am {fmtDate(rule.measure.measured_at)}, hochgerechnet {fmtNum(rule.measure.projected_pct)} %</span></span>
            <strong>{fmtNum(rule.measure.projected_pct / rule.measure.limit_pct * 100, 0)} %</strong>
          </li>
        )}
      </ul>
      <p className="muted small">
        100 % entspricht {[b.interval_km && `${fmtKm(b.interval_km)} km`, b.interval_months && `${b.interval_months} Monaten`].filter(Boolean).join(" oder ")}
        {b.interval_km && b.interval_months ? ", je nachdem was zuerst erreicht ist" : ""}.
        {b.wet_factor > 1 ? ` Bei Nässe zählt ein Kilometer ×${fmtNum(b.wet_factor)}.` : " Diese Regel reagiert nicht auf Nässe."}
        {!b.damp_enabled && " Nebel und feuchte Luft sind in den Einstellungen abgeschaltet."}
      </p>
    </div>
  );
}

function RuleRow({ rule, onDelete, onDone, onChanged, disabled }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState({ performed_at: today(), time: nowTime(), note: "", variant: rule.variant || "hot_wax", result: "good" });
  const [hintOpen, setHintOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const unknown = rule.status === "unknown";
  const [chkOpen, setChkOpen] = useState(false);
  const [chk, setChk] = useState({ km: rule.check_interval_km ?? "", months: rule.check_interval_months ?? "" });
  const ck = rule.check;
  let mark = null;
  if (ck && !unknown) {
    if (ck.due) mark = Math.min(rule.progress, 1);
    else {
      const at = [];
      if (ck.km_left != null && rule.interval_km) at.push((rule.effective_km + ck.km_left) / rule.interval_km);
      if (ck.months_left != null && rule.interval_months) at.push((rule.months_since + ck.months_left) / rule.interval_months);
      if (at.length) mark = Math.min(...at);
      if (mark != null && mark > 1) mark = null; // die Prüfung käme erst nach dem Tausch
    }
  }
  const checkLine = ck && (ck.due
    ? "Sichtprüfung fällig. Tippe unten bei der Komponente auf Zustand prüfen."
    : `Nächste Sichtprüfung in ${[ck.km_left != null && `${fmtKm(ck.km_left)} km`, ck.months_left != null && `${fmtNum(ck.months_left, 0)} ${Math.round(ck.months_left) === 1 ? "Monat" : "Monaten"}`].filter(Boolean).join(" oder ")}.`);
  const showCheckEdit = !disabled && (ck || rule.visual_check || rule.check_interval_km != null || rule.check_interval_months != null);

  async function saveCheck(e) {
    e.preventDefault();
    const n = (v) => (v === "" || v == null ? null : Number(v));
    await api.put(`/rules/${rule.id}/check`, { check_interval_km: n(chk.km), check_interval_months: n(chk.months) });
    setChkOpen(false);
    toast("Prüfintervall gespeichert.");
    await onChanged?.();
  }

  const kind = rule.is_inspection ? RULE_KINDS.check : rule.visual_check ? RULE_KINDS.replace : RULE_KINDS.service;

  const variantName = rule.variants?.find((v) => v.key === rule.variant)?.name;
  const pctText = `${Math.min(Math.round(rule.progress * 100), 999)} %`;
  const wetExtra = Math.round((rule.effective_km ?? 0) - (rule.km_since ?? 0));
  const limits = [
    variantName && `zuletzt ${variantName}`,
    !unknown && pctText,
    rule.km_since > 0 || rule.interval_km ? `${fmtKm(rule.km_since)} km gefahren` : null,
    // Der Prozentwert rechnet mit Nässe. Ohne diesen Zusatz sieht die Zeile aus, als würde sie sich verrechnen.
    wetExtra > 0 ? `durch Nässe wie ${fmtKm(rule.effective_km)} km` : null,
    !unknown && rule.interval_km ? `von ${fmtKm(rule.interval_km)} km` : null,
  ].filter(Boolean).join(" · ");

  // Restreichweite als Spanne: trocken hält das Teil länger, bei Dauernässe kürzer.
  const lf = rule.left;
  const leftLine = !unknown && lf && (lf.km != null
    ? (lf.km > 0
        ? `Noch etwa ${fmtKm(lf.km)} km${lf.km_dry > lf.km_wet && lf.km_dry - lf.km_wet > 10 ? ` · trocken ${fmtKm(lf.km_dry)} km, durchweg bei Nässe ${fmtKm(lf.km_wet)} km` : ""}${lf.months != null ? ` · oder ${fmtNum(lf.months, 0)} ${Math.round(lf.months) === 1 ? "Monat" : "Monate"}` : ""}.`
        : `Überfällig: etwa ${fmtKm(-lf.km)} km über dem Intervall.`)
    : (lf.months != null ? `Noch etwa ${fmtNum(lf.months, 0)} ${Math.round(lf.months) === 1 ? "Monat" : "Monate"}.` : null));

  const a = rule.assessment;
  const RESULTS = CHECK_RESULT;
  const visualLine = a?.visual && (a.result === "replace"
    ? `Zustand am ${fmtDate(a.date)}: schlecht, jetzt fällig.`
    : a.result === "watch"
      ? `Zustand am ${fmtDate(a.date)}: im Auge behalten, Intervall halbiert${a.km_left != null ? `, noch etwa ${fmtKm(a.km_left)} km` : ""}.`
      : `Zustand am ${fmtDate(a.date)}: okay, Intervall startet neu.`);
  const assessLine = visualLine || a && (rule.is_inspection
    ? `Letzte Prüfung am ${fmtDate(a.date)}: ${RESULTS[a.result]}${a.result === "watch" ? ", früher erneut prüfen" : ""}.`
    : `Nach der Prüfung am ${fmtDate(a.date)} (${RESULTS[a.result]}): ${a.result === "replace" ? "jetzt wechseln" : `noch etwa ${fmtKm(a.km_left)} km`}${a.changed ? `, angepasstes Intervall ${fmtKm(a.interval_km)} km` : ", das bestätigt die Schätzung aus den Kilometern"}.`);

  async function submit(e) {
    e.preventDefault();
    await onDone(done);
    setOpen(false);
    setDone({ performed_at: today(), time: nowTime(), note: "", variant: done.variant, result: "good" });
  }

  return (
    <li className="rule-row">
      <div className="rule-top">
        <strong>{rule.label}</strong>
        <span className={`rule-kind kind-${kind.key}`} title={kind.title}>{kind.name}</span>
        {ck?.due && <span className="pill pill-due">Prüfen fällig</span>}
        <StatusPill status={rule.status} />
      </div>
      {!unknown && <Gauge progress={rule.progress} status={rule.status} mark={mark} markDue={!!ck?.due} />}
      <div className="rule-bottom">
        <span className="muted small">
          {unknown ? "Trage unten ein Einbaudatum ein oder tippe auf Gewartet." : limits}
          {!unknown && rule.breakdown && (
            <button type="button" className="info-btn" onClick={() => setInfoOpen(!infoOpen)} aria-expanded={infoOpen} aria-label="Zusammensetzung der Abnutzung anzeigen" title="Wie setzt sich das zusammen?">i</button>
          )}
        </span>
        <span className="rule-actions">
          {rule.hint && (
            <button className="link small" onClick={() => setHintOpen(!hintOpen)}>
              {hintOpen ? "Hinweis ausblenden" : "Hinweis"}
            </button>
          )}
          {rule.guides?.length > 0 && (
            <button className="link small" onClick={() => setGuideOpen(!guideOpen)} aria-expanded={guideOpen}>
              {guideOpen ? "Anleitungen ausblenden" : "Anleitung"}
            </button>
          )}
          {showCheckEdit && <button className="link small" onClick={() => setChkOpen(!chkOpen)}>Prüfintervall</button>}
          {!disabled && !rule.visual_check && <button className="link small" onClick={() => setOpen(!open)}>{rule.is_inspection ? "Geprüft" : "Gewartet"}</button>}
          <button className="link small" onClick={onDelete}>Regel löschen</button>
        </span>
      </div>
      {infoOpen && <WearInfo rule={rule} onClose={() => setInfoOpen(false)} />}
      {leftLine && <p className="muted small wet-line">{leftLine}</p>}
      {checkLine && !unknown && <p className="muted small wet-line check-line">{checkLine}</p>}
      {chkOpen && (
        <form className="inline-form" onSubmit={saveCheck}>
          <label>Sichtprüfung alle … km<input type="number" min="0" value={chk.km} onChange={(e) => setChk({ ...chk, km: e.target.value })} placeholder="Standard" /></label>
          <label>oder alle … Monate<input type="number" min="0" value={chk.months} onChange={(e) => setChk({ ...chk, months: e.target.value })} placeholder="Standard" /></label>
          <button className="btn primary">Speichern</button>
          <button type="button" className="btn" onClick={() => setChkOpen(false)}>Abbrechen</button>
          <p className="hint span-all">Leer lassen: Standardwert. 0 in beiden Feldern: keine Prüferinnerung für diese Regel.</p>
        </form>
      )}
      {assessLine && <p className="muted small wet-line">{assessLine}</p>}
      {hintOpen && rule.hint && <p className="hint-box small">{rule.hint}</p>}
      {guideOpen && (
        <ul className="guide-list">
          {rule.guides.map((g) => (
            <li key={g.url}>
              <a href={g.url} target="_blank" rel="noopener noreferrer">{g.title}</a>
              <span className="muted small">
                {g.source}{g.lang === "en" ? ", Englisch" : ""}{g.video ? " · mit Video" : ""}
              </span>
            </li>
          ))}
          <li className="muted small">Die Links führen zu fremden Seiten. Bei Bremsen und Steuersatz im Zweifel eine Werkstatt fragen.</li>
        </ul>
      )}
      {open && (
        <form className="inline-form" onSubmit={submit}>
          <label>Datum<input type="date" value={done.performed_at} onChange={(e) => setDone({ ...done, performed_at: e.target.value })} required /></label>
          <label>Uhrzeit<input type="time" value={done.time} onChange={(e) => setDone({ ...done, time: e.target.value })} /></label>
          {rule.variants && (
            <label>
              Wachsart
              <select value={done.variant} onChange={(e) => setDone({ ...done, variant: e.target.value })}>
                {rule.variants.map((v) => <option key={v.key} value={v.key}>{v.name}, alle {fmtKm(v.interval_km)} km</option>)}
              </select>
            </label>
          )}
          {rule.is_inspection && (
            <label>
              Ergebnis
              <select value={done.result} onChange={(e) => setDone({ ...done, result: e.target.value })}>
                <option value="good">Gut, noch lange nutzbar</option>
                <option value="watch">Beobachten, bald tauschen</option>
                <option value="replace">Tauschen, jetzt</option>
              </select>
            </label>
          )}
          <label className="grow">Notiz<input value={done.note} onChange={(e) => setDone({ ...done, note: e.target.value })} /></label>
          <button className="btn primary">{rule.is_inspection ? "Als geprüft eintragen" : "Als gewartet eintragen"}</button>
          <button type="button" className="btn" onClick={() => setOpen(false)}>Abbrechen</button>
          <p className="hint" style={{ flexBasis: "100%" }}>Mit Uhrzeit zählen nur Fahrten, die danach begonnen haben. Ohne Uhrzeit zählt der ganze Tag.</p>
        </form>
      )}
    </li>
  );
}

function ComponentCard({ comp, onChanged, expandSignal }) {
  const [open, setOpen] = useState(false);
  const [rules, setRules] = useState([]);
  const [logs, setLogs] = useState([]);
  const [panel, setPanel] = useState(null); // "log" | "rule" | "replace" | "date" | null
  const [log, setLog] = useState({ performed_at: today(), time: nowTime(), note: "" });
  const [rule, setRule] = useState({ label: "", interval_km: "", interval_months: "", wet_factor: 1 });
  const [repl, setRepl] = useState({ performed_at: today(), name: comp.name, brand: comp.brand ?? "" });
  const [installed, setInstalled] = useState(comp.installed_at || today());
  const [shop, setShop] = useState(comp.shop_url ?? "");
  const [error, setError] = useState("");

  const loadDetails = useCallback(async () => {
    const [r, l] = await Promise.all([
      api.get(`/components/${comp.id}/rules`),
      api.get(`/components/${comp.id}/logs`),
    ]);
    setRules(r);
    setLogs(l);
  }, [comp.id]);

  useEffect(() => { if (open) loadDetails().catch((e) => setError(e.message)); }, [open, loadDetails, comp.km]);
  useEffect(() => { if (expandSignal) setOpen(expandSignal.open); }, [expandSignal]);

  async function refresh() {
    await loadDetails();
    onChanged();
  }

  async function guarded(fn) {
    setError("");
    try {
      await fn();
    } catch (err) {
      setError(err.message);
    }
  }

  const addLog = (e) => {
    e.preventDefault();
    return guarded(async () => {
      await api.post(`/components/${comp.id}/logs`, { performed_at: log.performed_at, performed_time: toTime(log.time), note: log.note || null });
      setPanel(null);
      setLog({ performed_at: today(), time: nowTime(), note: "" });
      await refresh();
    });
  };

  const addRule = (e) => {
    e.preventDefault();
    return guarded(async () => {
      await api.post(`/components/${comp.id}/rules`, {
        label: rule.label,
        interval_km: rule.interval_km ? Number(rule.interval_km) : null,
        interval_months: rule.interval_months ? Number(rule.interval_months) : null,
        wet_factor: Number(rule.wet_factor) || 1,
      });
      setPanel(null);
      setRule({ label: "", interval_km: "", interval_months: "", wet_factor: 1 });
      await refresh();
    });
  };

  const ruleDone = (r, data) =>
    guarded(async () => {
      await api.post(`/rules/${r.id}/done`, {
        performed_at: data.performed_at, performed_time: toTime(data.time), note: data.note || null,
        variant: r.variants ? data.variant : null,
        result: r.is_inspection ? data.result : null,
      });
      await refresh();
    });

  const removeRule = (id) =>
    guarded(async () => {
      await api.del(`/rules/${id}`);
      await refresh();
    });

  const replace = (e) => {
    e.preventDefault();
    return guarded(async () => {
      await api.post(`/components/${comp.id}/replace`, {
        performed_at: repl.performed_at, name: repl.name || null, brand: repl.brand || null,
      });
      setPanel(null);
      onChanged();
    });
  };

  const saveInstallDate = (e) => {
    e.preventDefault();
    return guarded(async () => {
      const { id, km, status, ...rest } = comp;
      await api.put(`/components/${id}`, { ...rest, installed_at: installed || null });
      setPanel(null);
      onChanged();
    });
  };

  const saveShop = (e) => {
    e.preventDefault();
    return guarded(async () => {
      const { id, km, status, ...rest } = comp;
      await api.put(`/components/${id}`, { ...rest, shop_url: shop.trim() || null });
      setPanel(null);
      onChanged();
    });
  };

  const clearInstallDate = () =>
    guarded(async () => {
      const { id, km, status, ...rest } = comp;
      await api.put(`/components/${id}`, { ...rest, installed_at: null });
      setInstalled(today());
      setPanel(null);
      onChanged();
    });

  const unretire = () =>
    guarded(async () => {
      const { id, km, status, ...rest } = comp;
      await api.put(`/components/${id}`, { ...rest, retired_at: null });
      onChanged();
    });

  const removeLog = (l) =>
    guarded(async () => {
      if (!await confirmDialog(`Wartung vom ${fmtDate(l.performed_at)} wirklich löschen?`)) return;
      await api.del(`/logs/${l.id}`);
      await refresh();
    });

  const retire = () =>
    guarded(async () => {
      const { id, km, status, ...rest } = comp;
      await api.put(`/components/${id}`, { ...rest, retired_at: today() });
      onChanged();
    });

  const remove = () =>
    guarded(async () => {
      if (!await confirmDialog(`„${comp.name}“ wirklich löschen?`)) return;
      await api.del(`/components/${comp.id}`);
      onChanged();
    });

  const retired = !!comp.retired_at;
  const noDate = !comp.installed_effective;

  return (
    <article className={`component ${retired ? "retired" : ""} ${!retired && comp.status === "due" ? "is-due" : ""} ${!retired && comp.status === "soon" ? "is-soon" : ""}`}>
      <button type="button" className="component-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="chevron" aria-hidden="true" />
        <span className="component-title">
          <span className="muted small">{CATEGORIES[comp.category] ?? comp.category}</span>
          <h3>{comp.name}</h3>
        </span>
        <span className="component-km">
          <strong>{fmtKm(comp.km)}</strong> <span className="muted">km</span>
          {retired && <span className="pill pill-muted">Ausgemustert</span>}
          {!retired && comp.status !== "ok" && <StatusPill status={comp.status} />}
        </span>
      </button>
      {open && <div className="component-body">
      <p className="muted small">
        {comp.brand ? `${comp.brand} · ` : ""}
        {noDate ? "Einbaudatum unbekannt" : comp.installed_inherited ? `seit dem Kauf des Rades am ${fmtDate(comp.installed_effective)}` : `eingebaut am ${fmtDate(comp.installed_at)}`}
        {retired ? `, ausgemustert am ${fmtDate(comp.retired_at)}` : ""}
        {safeUrl(comp.shop_url) && <> · <a href={safeUrl(comp.shop_url)} target="_blank" rel="noopener noreferrer">Nachkaufen</a></>}
      </p>

      {rules.length > 0 && (
        <ul className="rule-list">
          {rules.map((r) => (
            <RuleRow
              key={r.id}
              rule={r}
              disabled={retired}
              onDelete={() => removeRule(r.id)}
              onDone={(d) => ruleDone(r, d)}
              onChanged={refresh}
            />
          ))}
        </ul>
      )}

      <CheckGuide category={comp.category} />
      <VisualCheck comp={comp} logs={logs} disabled={retired} onSaved={refresh} />

      {comp.category === "chain" && (
        <ChainMeasure comp={comp} rule={rules.find((r) => r.measure !== undefined && r.measure !== null) ?? rules.find((r) => r.label === "Kette wechseln")} disabled={retired} onChanged={refresh} />
      )}

      {logs.length > 0 && (
        <details className="howto log-history">
          <summary>
            Wartungsverlauf ({logs.length}), zuletzt {fmtDate(logs[0].performed_at)}
          </summary>
          <ul className="log-list">
            {logs.map((l) => {
              const r = rules.find((x) => x.id === l.rule_id);
              const variant = r?.variants?.find((v) => v.key === l.variant)?.name;
              return (
                <li key={l.id}>
                  <span>
                    <strong>{fmtDate(l.performed_at)}{l.performed_time ? `, ${l.performed_time.slice(0, 5)} Uhr` : ""}</strong>{" "}
                    <span className="muted">{r ? r.label : l.rule_id ? "Regel gelöscht" : l.result ? "Zustand geprüft" : "ganze Komponente"}</span>
                    {variant ? `, ${variant}` : ""}{l.result ? `, Ergebnis: ${CHECK_RESULT[l.result]}` : ""}{l.note ? ` – ${l.note}` : ""}
                    {l.performed_by && <span className="muted small"> (durch {l.performed_by})</span>}
                  </span>
                  <button className="link small danger" onClick={() => removeLog(l)}>Löschen</button>
                </li>
              );
            })}
          </ul>
        </details>
      )}

      {panel === "date" && (
        <form className="inline-form" onSubmit={saveInstallDate}>
          <label>Eingebaut am<input type="date" value={installed} onChange={(e) => setInstalled(e.target.value)} /></label>
          <button className="btn primary">Datum speichern</button>
          {comp.installed_at && <button type="button" className="btn" onClick={clearInstallDate}>Datum entfernen</button>}
          <button type="button" className="btn" onClick={() => setPanel(null)}>Abbrechen</button>
          <p className="hint span-all">Ohne eigenes Einbaudatum gilt das Kaufdatum des Rades, und ohne beides zählt BikeHelper erst ab der nächsten eingetragenen Wartung.</p>
        </form>
      )}

      {panel === "log" && (
        <form className="inline-form" onSubmit={addLog}>
          <label>Datum<input type="date" value={log.performed_at} onChange={(e) => setLog({ ...log, performed_at: e.target.value })} required /></label>
          <label>Uhrzeit<input type="time" value={log.time} onChange={(e) => setLog({ ...log, time: e.target.value })} /></label>
          <label className="grow">Notiz<input value={log.note} onChange={(e) => setLog({ ...log, note: e.target.value })} placeholder="z. B. gereinigt und geölt" /></label>
          <button className="btn primary">Wartung speichern</button>
          <button type="button" className="btn" onClick={() => setPanel(null)}>Abbrechen</button>
        </form>
      )}

      {panel === "shop" && (
        <form className="inline-form" onSubmit={saveShop}>
          <label className="grow">Einkaufslink<input type="url" value={shop} onChange={(e) => setShop(e.target.value)} placeholder="https://" maxLength={500} /></label>
          <button className="btn primary">Link speichern</button>
          <button type="button" className="btn" onClick={() => setPanel(null)}>Abbrechen</button>
          <p className="hint span-all">Hier kaufst du dieses Teil nach. Der Link gehört zu diesem Rad und wird beim Wechsel automatisch ans neue Teil übernommen. Leer lassen entfernt ihn.</p>
        </form>
      )}

      {panel === "replace" && (
        <form className="inline-form" onSubmit={replace}>
          <label>Getauscht am<input type="date" value={repl.performed_at} onChange={(e) => setRepl({ ...repl, performed_at: e.target.value })} required /></label>
          <label className="grow">Neues Teil<input value={repl.name} onChange={(e) => setRepl({ ...repl, name: e.target.value })} /></label>
          <label>Marke<input value={repl.brand} onChange={(e) => setRepl({ ...repl, brand: e.target.value })} /></label>
          <button className="btn primary">Teil tauschen</button>
          <button type="button" className="btn" onClick={() => setPanel(null)}>Abbrechen</button>
          <p className="hint span-all">Das alte Teil wird ausgemustert, das neue übernimmt alle Wartungsregeln und zählt ab 0 km.</p>
        </form>
      )}

      {panel === "rule" && (
        <form className="inline-form" onSubmit={addRule}>
          <label className="grow">Aufgabe<input value={rule.label} onChange={(e) => setRule({ ...rule, label: e.target.value })} placeholder="z. B. Kette wechseln" required /></label>
          <label>Alle … km<input type="number" min="1" value={rule.interval_km} onChange={(e) => setRule({ ...rule, interval_km: e.target.value })} /></label>
          <label>Oder alle … Monate<input type="number" min="1" value={rule.interval_months} onChange={(e) => setRule({ ...rule, interval_months: e.target.value })} /></label>
          <label>Nässefaktor<input type="number" min="1" max="5" step="0.1" value={rule.wet_factor} onChange={(e) => setRule({ ...rule, wet_factor: e.target.value })} /></label>
          <button className="btn primary">Regel speichern</button>
          <button type="button" className="btn" onClick={() => setPanel(null)}>Abbrechen</button>
        </form>
      )}

      {error && <p className="error" role="alert">{error}</p>}

      {!retired && (
        <div className="actions">
          <button className={`btn small ${noDate ? "primary" : ""}`} onClick={() => setPanel("date")}>
            {noDate ? "Einbaudatum eintragen" : "Einbaudatum ändern"}
          </button>
          <button className="btn small" onClick={() => setPanel("replace")}>Teil getauscht</button>
          <button className="btn small" onClick={() => setPanel("shop")}>{comp.shop_url ? "Einkaufslink ändern" : "Einkaufslink"}</button>
          <button className="btn small" onClick={() => setPanel("log")}>Gewartet eintragen</button>
          <button className="btn small" onClick={() => setPanel("rule")}>Regel hinzufügen</button>
          <button className="btn small" onClick={retire}>Ausmustern</button>
          <button className="link small danger" onClick={remove}>Löschen</button>
        </div>
      )}
      {retired && (
        <div className="actions">
          <button className="btn small" onClick={unretire}>Wieder einbauen</button>
          <button className="link small danger" onClick={remove}>Löschen</button>
        </div>
      )}
      </div>}
    </article>
  );
}

function BikeEdit({ bike, onSaved, onCancel }) {
  const [form, setForm] = useState({ ...bike });
  const [error, setError] = useState("");
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setError("");
    try {
      const { id, total_km, component_count, due_count, unknown_count, tire_set, ...rest } = bikePayload(form);
      await api.put(`/bikes/${bike.id}`, rest);
      onSaved();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <form className="panel form-grid" onSubmit={submit}>
      <h2 className="span-all">Rad bearbeiten</h2>
      <label>Name<input value={form.name} onChange={set("name")} required /></label>
      <label>
        Art
        <select value={form.type} onChange={set("type")}>
          {Object.entries(BIKE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      <label>Marke<input value={form.brand ?? ""} onChange={set("brand")} /></label>
      <label>Modell<input value={form.model ?? ""} onChange={set("model")} /></label>
      <BikeFields form={form} setForm={setForm} />
      {form.chain_lube !== (bike.chain_lube || "oil") && (
        <p className="hint span-all">
          Beim Speichern werden die Regeln der Kette (Schmieren und Wechseln) auf die neue Schmierung umgestellt.
          Bereits eingetragene Wartungen bleiben erhalten.
        </p>
      )}
      {error && <p className="error span-all" role="alert">{error}</p>}
      <div className="actions span-all">
        <button className="btn primary">Speichern</button>
        <button type="button" className="btn" onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  );
}

const FIT_HEAD = [
  ["fitter", "Fitter", "text"], ["saddle_model", "Sattel", "text"], ["pedal_system", "Pedalsystem", "text"],
  ["crank_mm", "Kurbellänge (mm)", "number"], ["frame_size", "Rahmengröße", "text"],
];

const fitNum = (v) => String(Math.round(v * 100) / 100).replace(".", ",");
const fitSign = (v) => (v > 0 ? "+" : v < 0 ? "−" : "±") + fitNum(Math.abs(v));

function FittingForm({ fields, initial, others = [], onSave, onCancel }) {
  const toForm = (f) => ({
    fitted_on: f?.fitted_on || today(),
    fitter: f?.fitter || "", saddle_model: f?.saddle_model || "", pedal_system: f?.pedal_system || "",
    crank_mm: f?.crank_mm ?? "", frame_size: f?.frame_size || "", notes: f?.notes || "",
    initial: Object.fromEntries(fields.map((x) => [x.key, f?.initial?.[x.key] ?? ""])),
    optimized: Object.fromEntries(fields.map((x) => [x.key, f?.optimized?.[x.key] ?? ""])),
  });
  const [form, setForm] = useState(toForm(initial));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }));
  const setVal = (col, k, v) => setForm((p) => ({ ...p, [col]: { ...p[col], [k]: v } }));

  // Dein Körper ist derselbe: Die optimierten Werte eines anderen Rads sind der beste Startpunkt.
  function takeOver(id) {
    const src = others.find((o) => String(o.id) === String(id));
    if (!src) return;
    setForm((p) => ({
      ...p,
      saddle_model: src.saddle_model || p.saddle_model, pedal_system: src.pedal_system || p.pedal_system,
      crank_mm: src.crank_mm ?? p.crank_mm,
      initial: Object.fromEntries(fields.map((x) => [x.key, src.optimized?.[x.key] ?? src.initial?.[x.key] ?? ""])),
    }));
  }

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError("");
    const num = (v) => (v === "" || v == null ? null : Number(String(v).replace(",", ".")));
    const clean = (col) => Object.fromEntries(Object.entries(col).filter(([, v]) => v !== "" && v != null)
      .map(([k, v]) => [k, fields.find((x) => x.key === k)?.kind === "num" ? num(v) : v]));
    try {
      await onSave({
        fitted_on: form.fitted_on, fitter: form.fitter || null, saddle_model: form.saddle_model || null, pedal_system: form.pedal_system || null,
        crank_mm: num(form.crank_mm), frame_size: form.frame_size || null, notes: form.notes || null,
        initial: clean(form.initial), optimized: clean(form.optimized),
      });
    } catch (err) { setError(err.message); setBusy(false); }
  }

  return (
    <form className="fit-form" onSubmit={submit}>
      <div className="fit-head-inputs">
        <label>Datum<input type="date" max={today()} value={form.fitted_on} onChange={(e) => set("fitted_on", e.target.value)} required /></label>
        {FIT_HEAD.map(([k, label, type]) => (
          <label key={k}>{label}<input type={type} step={type === "number" ? "0.5" : undefined} value={form[k]} onChange={(e) => set(k, e.target.value)} /></label>
        ))}
      </div>
      {others.length > 0 && (
        <label className="fit-take">Werte von einem anderen Rad übernehmen
          <select defaultValue="" onChange={(e) => { takeOver(e.target.value); e.target.value = ""; }}>
            <option value="">bitte wählen</option>
            {others.map((o) => <option key={o.id} value={o.id}>{o.bike_name} · {fmtDate(o.fitted_on)}</option>)}
          </select>
        </label>
      )}
      <div className="fit-grid" role="group" aria-label="Messwerte">
        <span className="fit-col-h">Messwert</span><span className="fit-col-h">Ausgangsposition</span><span className="fit-col-h">Optimiert</span>
        {fields.map((f) => (
          <Fragment key={f.key}>
            <span className="fit-label">{f.label}{f.unit && <span className="muted small"> ({f.unit})</span>}</span>
            {["initial", "optimized"].map((col) => (
              <input key={col} aria-label={`${f.label}, ${col === "initial" ? "Ausgangsposition" : "optimiert"}`}
                type={f.kind === "num" ? "number" : "text"} step={f.kind === "num" ? "0.1" : undefined}
                value={form[col][f.key]} onChange={(e) => setVal(col, f.key, e.target.value)} />
            ))}
          </Fragment>
        ))}
      </div>
      <label>Tipps und Notizen<textarea rows="3" maxLength="2000" value={form.notes} onChange={(e) => set("notes", e.target.value)} placeholder="z. B. Lenker mit 360 bis 380 mm Breite, Einlegesohlen, Hinweise des Fitters" /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions">
        <button className="btn primary" disabled={busy}>Speichern</button>
        <button type="button" className="btn" onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  );
}

function FittingCard({ fit, fields, body = {}, typical = {}, onEdit, onDelete, latest }) {
  const rows = fields.filter((f) => fit.initial?.[f.key] != null || fit.optimized?.[f.key] != null);
  const show = (f, v) => (v == null ? "–" : f.kind === "num" ? `${fitNum(v)} ${f.unit}` : v);
  // Anteil am Körpermaß: macht die Werte vergleichbar und auf das nächste Rad übertragbar
  const base = { inseam: body.inseam_cm, height: body.height_cm };
  const shareOf = (ref, cm) => (ref && base[ref] && typeof cm === "number" ? (cm / base[ref]) * 100 : null);
  const share = (f, v) => (f.kind === "num" && f.unit === "cm" ? shareOf(f.ref, v) : null);
  const crankShare = fit.crank_mm && base.inseam ? (fit.crank_mm / 10 / base.inseam) * 100 : null;
  const notes = [];
  for (const f of rows) {
    const t = typical[f.key], p = share(f, fit.optimized?.[f.key]);
    if (t && p != null && (p < t.lo || p > t.hi)) {
      notes.push(`${f.label}: ${fitNum(p)} % der Innenbeinlänge, verbreitet sind ${fitNum(t.lo)} bis ${fitNum(t.hi)} %. Dein Fitter hat das gemessen, die Faustregel ist nur eine grobe Einordnung.`);
    }
  }
  if (crankShare != null && typical.crank && (crankShare < typical.crank.lo || crankShare > typical.crank.hi)) {
    notes.push(`Kurbel: ${fitNum(crankShare)} % der Innenbeinlänge, verbreitet sind ${fitNum(typical.crank.lo)} bis ${fitNum(typical.crank.hi)} %.`);
  }
  const head = [
    fit.saddle_model && ["Sattel", fit.saddle_model], fit.pedal_system && ["Pedale", fit.pedal_system],
    fit.crank_mm && ["Kurbel", `${fitNum(fit.crank_mm)} mm${crankShare != null ? ` · ${fitNum(crankShare)} % IBL` : ""}`],
    fit.frame_size && ["Rahmen", fit.frame_size],
  ].filter(Boolean);
  return (
    <div className="fit-card">
      <div className="fit-card-top">
        <strong>{fmtDate(fit.fitted_on)}{fit.fitter ? ` · ${fit.fitter}` : ""}</strong>
        {latest && <span className="chip chip-strong">aktuell</span>}
        <span className="rule-actions">
          <button className="link small" onClick={onEdit}>Bearbeiten</button>
          <button className="link small danger" onClick={onDelete}>Löschen</button>
        </span>
      </div>
      {head.length > 0 && <div className="chips">{head.map(([k, v]) => <span key={k} className="chip">{k}: {v}</span>)}</div>}
      {rows.length > 0 && (
        <div className="fit-table" role="table" aria-label="Messwerte">
          <div className="fit-row fit-row-h" role="row"><span role="columnheader">Messwert</span><span role="columnheader">Vorher</span><span role="columnheader">Optimiert</span><span role="columnheader">Änderung</span></div>
          {rows.map((f) => {
            const a = fit.initial?.[f.key]; const b = fit.optimized?.[f.key];
            const p = share(f, b);
            return (
              <div key={f.key} className="fit-row" role="row">
                <span role="cell">{f.label}</span>
                <span role="cell">{show(f, a)}</span>
                <span role="cell"><strong>{show(f, b)}</strong>{p != null && <span className="muted small"> · {fitNum(p)} % {f.ref === "inseam" ? "IBL" : "Größe"}</span>}</span>
                <span role="cell" className="fit-delta">{f.kind === "num" && a != null && b != null && a !== b ? <span className="chip chip-wet">{fitSign(b - a)} {f.unit}</span> : ""}</span>
              </div>
            );
          })}
        </div>
      )}
      {notes.map((n) => <p key={n} className="muted small">{n}</p>)}
      {!base.inseam && rows.length > 0 && (
        <p className="muted small">Trage unter <Link to="/settings">Einstellungen</Link> Körpergröße und Innenbeinlänge ein, dann zeigt BikeHelper die Werte auch als Anteil deines Körpers (IBL = Innenbeinlänge) und überträgt sie leichter auf das nächste Rad.</p>
      )}
      {fit.notes && <p className="small fit-notes">{fit.notes}</p>}
    </div>
  );
}

function FitViews({ fit }) {
  const [view, setView] = useState("side");
  const props = { initial: fit.initial, optimized: fit.optimized, crankMm: fit.crank_mm, frameSize: fit.frame_size };
  return (
    <div className="fit-views">
      <div className="seg" role="tablist" aria-label="Darstellung">
        {[["side", "Seitenansicht"], ["model", "3D-Modell"]].map(([k, label]) => (
          <button key={k} role="tab" aria-selected={view === k} className={`btn small${view === k ? " primary" : ""}`} onClick={() => setView(k)}>{label}</button>
        ))}
      </div>
      {view === "side" ? <FitDiagram {...props} /> : <FitModel3D {...props} />}
    </div>
  );
}

function FittingPanel({ bike }) {
  const [meta, setMeta] = useState({ fields: [], body: {}, typical: {} });
  const [others, setOthers] = useState([]);
  const fields = meta.fields;
  const [fits, setFits] = useState([]);
  const [editing, setEditing] = useState(null); // null | "new" | fitting
  const [all, setAll] = useState(false);

  const load = useCallback(() => api.get(`/bikes/${bike.id}/fittings`).then(setFits).catch(() => {}), [bike.id]);
  useEffect(() => {
    load();
    api.get("/fitting/fields").then((r) => setMeta({ fields: r.fields || [], body: r.body || {}, typical: r.typical || {} })).catch(() => {});
    api.get("/fittings").then((r) => setOthers(r.filter((f) => f.bike_id !== bike.id))).catch(() => {});
  }, [load, bike.id]);

  async function save(data) {
    if (editing === "new") await api.post(`/bikes/${bike.id}/fittings`, data);
    else await api.put(`/fittings/${editing.id}`, data);
    setEditing(null); toast("Fitting gespeichert."); await load();
  }
  async function remove(f) {
    if (!await confirmDialog(`Das Fitting vom ${fmtDate(f.fitted_on)} wirklich löschen?`)) return;
    await api.del(`/fittings/${f.id}`); await load();
  }
  const shown = all ? fits : fits.slice(0, 1);
  const key = `bh-fit-open-${bike.id}`;
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(key) === "1"; } catch { return false; } });
  const toggle = () => setOpen((o) => { try { localStorage.setItem(key, o ? "0" : "1"); } catch { /* ohne Speicher */ } return !o; });
  const latest = fits[0];

  return (
    <section className="panel fit-panel">
      <div className="fit-panel-head">
        <button className="fit-toggle" onClick={toggle} aria-expanded={open} aria-controls={`fit-body-${bike.id}`}>
          <span className={`fit-chevron${open ? " open" : ""}`} aria-hidden="true">›</span>
          <h2>Bikefitting</h2>
          {!open && latest && <span className="muted small">Stand {fmtDate(latest.fitted_on)}</span>}
        </button>
        {open && !editing && <button className="btn small primary" onClick={() => setEditing("new")}>Fitting eintragen</button>}
      </div>
      {open && (
        <div id={`fit-body-${bike.id}`}>
          {fits.length === 0 && !editing && <p className="muted small">Trage hier die Werte aus dem Maßblatt deines Fitters ein: Sattelhöhe, Versatz, Vorbau, Lenker und mehr, vorher und nachher.</p>}
          {editing && fields.length > 0 && <FittingForm fields={fields} initial={editing === "new" ? null : editing} others={editing === "new" ? others : []} onSave={save} onCancel={() => setEditing(null)} />}
          {!editing && latest && <FitViews fit={latest} />}
          {!editing && shown.map((f, i) => <FittingCard key={f.id} fit={f} fields={fields} body={meta.body} typical={meta.typical} latest={i === 0 && fits.length > 1} onEdit={() => setEditing(f)} onDelete={() => remove(f)} />)}
          {!editing && fits.length > 1 && <button className="link small" onClick={() => setAll(!all)}>{all ? "Frühere ausblenden" : `Frühere Fittings anzeigen (${fits.length - 1})`}</button>}
          {!editing && <FitCamera bike={bike} fitting={latest} body={meta.body} />}
        </div>
      )}
    </section>
  );
}

function WashPanel({ bike, onChanged }) {
  const today = new Date().toISOString().slice(0, 10);
  const [washes, setWashes] = useState([]);
  const [exp, setExp] = useState(null);
  const [dried, setDried] = useState(true);
  const [day, setDay] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api.get(`/bikes/${bike.id}/exposure`).then(setExp).catch(() => {});
    return api.get(`/bikes/${bike.id}/washes`).then(setWashes).catch(() => {});
  }, [bike.id]);
  useEffect(() => { load(); }, [load]);

  async function add(e) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      await api.post(`/bikes/${bike.id}/washes`, { chain_dried: dried, day });
      toast("Eingetragen. Die Nässe zählt jetzt beim Verschleiß mit.");
      await load(); onChanged();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  async function remove(w) {
    await api.del(`/washes/${w.id}`);
    await load(); onChanged();
  }

  return (
    <section className="panel wash-panel">
      <h2>Nässe ohne Fahrt</h2>
      {exp && ((exp.stands > 0 && exp.storage === "outdoor") || exp.washes > 0) && (
        <div className="chips" style={{ marginBottom: ".6rem" }}>
          {exp.stands > 0 && exp.storage === "outdoor" && (
            <>
              <span className="chip chip-strong">Arbeitsplatz im Freien</span>
              <span className="chip">{exp.stands}× · {String(exp.stand_h).replace(".", ",")} h</span>
              <span className="chip chip-wet">{String(exp.stand_wet_h).replace(".", ",")} h nass</span>
            </>
          )}
          {exp.washes > 0 && (
            <>
              <span className="chip chip-strong">Nass geputzt</span>
              <span className="chip">{exp.washes}×</span>
            </>
          )}
        </div>
      )}
      <h3>Rad nass geputzt</h3>
      <p className="muted small">
        Wasser an Kette, Lagern und Bremsen belastet das Rad wie Fahrten im Regen. Mit abgetrockneter und frisch geölter Kette ist es deutlich weniger.
        Die Belastung fließt in alle Teile ein, die auf Nässe reagieren.
      </p>
      <form className="inline-form" onSubmit={add}>
        <label>Datum<input type="date" max={today} value={day} onChange={(e) => setDay(e.target.value)} required /></label>
        <label className="check"><input type="checkbox" checked={dried} onChange={(e) => setDried(e.target.checked)} /> Kette danach abgetrocknet und geölt</label>
        <button className="btn primary" disabled={busy}>Eintragen</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {washes.length > 0 && (
        <ul className="plain-list small">
          {washes.slice(0, 5).map((w) => (
            <li key={w.id}>
              {fmtDate(w.at)} · {w.chain_dried ? "Kette getrocknet" : "Kette nicht getrocknet"} {" "}
              <button className="link small danger" onClick={() => remove(w)}>Löschen</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function BikeDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [bike, setBike] = useState(null);
  const [components, setComponents] = useState([]);
  const [adding, setAdding] = useState(false);
  const [catalog, setCatalog] = useState(null);
  const [editing, setEditing] = useState(false);
  const [expandSignal, setExpandSignal] = useState(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const [b, c] = await Promise.all([api.get(`/bikes/${id}`), api.get(`/components?bike_id=${id}`)]);
      setBike(b);
      setComponents(c);
    } catch (err) {
      setError(err.message);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { api.get("/catalog").then(setCatalog).catch(() => {}); }, []);

  async function addStandard() {
    setError("");
    try {
      await api.post(`/bikes/${bike.id}/standard-components`, {});
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function toggleRetired() {
    const { id: _id, total_km, component_count, due_count, unknown_count, tire_set, shared_from, ...rest } = bike;
    await api.put(`/bikes/${bike.id}`, { ...rest, retired: !bike.retired });
    load();
  }

  async function removeBike() {
    if (!await confirmDialog(`„${bike.name}“ wirklich löschen? Die Komponenten bleiben ohne Rad erhalten.`)) return;
    await api.del(`/bikes/${bike.id}`);
    navigate("/garage");
  }

  if (error && !bike) return <p className="error" role="alert">{error}</p>;
  if (!bike) return <Loading />;

  const legacy = components.filter((c) => c.category === "tire_front" || c.category === "tire_rear");
  const tracked = components.filter((c) => !legacy.includes(c));
  const active = tracked.filter((c) => !c.retired_at);
  const retired = tracked.filter((c) => c.retired_at);
  const dueCount = active.filter((c) => c.status === "due").length;

  return (
    <>
      <p><Link to="/garage" className="link">← Zurück zur Garage</Link></p>
      {bike.shared_from && (
        <p className="notice" role="note">Das Rad gehört <strong>{bike.shared_from}</strong>. Du bearbeitest es als Mechaniker; Änderungen sieht der Besitzer sofort.</p>
      )}
      <header className="bike-hero">
        <div>
          <h1>{bike.name}</h1>
          <p className="muted">
            {BIKE_TYPES[bike.type] ?? bike.type}
            {bike.brand ? ` · ${bike.brand}` : ""}{bike.model ? ` ${bike.model}` : ""}
            {bike.purchased_at ? ` · gekauft am ${fmtDate(bike.purchased_at)}` : ""}
            {bike.retired ? " · ausgemustert" : ""}
          </p>
          <p className="muted small">
            Kette: {CHAIN_LUBES[bike.chain_lube || "oil"].name}
            {bike.tire_set ? ` · Reifen ${bike.tire_set.name}` : bike.tire_width_mm ? ` · Reifen ${bike.tire_width_mm} mm` : ""}
            {bike.tubeless === false ? " mit Schlauch" : bike.tire_width_mm ? ", tubeless" : ""}
          </p>
          <div className="actions">
            <button className="btn small" onClick={() => setEditing(true)}>Bearbeiten</button>
            <button className="btn small" onClick={toggleRetired}>
              {bike.retired ? "Wieder aktivieren" : "Ausmustern"}
            </button>
            {!bike.shared_from && <button className="link small danger" onClick={removeBike}>Rad löschen</button>}
          </div>
        </div>
        <div className="bike-hero-art">
          <BikeIllustration type={bike.type} tireMm={bike.tire_width_mm} ride title={BIKE_TYPES[bike.type] ?? "Rad"} />
          <Odometer km={bike.total_km} />
        </div>
      </header>

      {editing && (
        <BikeEdit bike={bike} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); load(); }} />
      )}

      <TireSets bike={bike} onChanged={load} expandSignal={expandSignal} />

      {!bike.shared_from && <FittingPanel bike={bike} />}

      {!bike.shared_from && <WashPanel bike={bike} onChanged={load} />}

      <header className="page-head">
        <h2>Komponenten <span className="muted small">{active.length}{dueCount > 0 ? `, ${dueCount} fällig` : ""}</span></h2>
        {!adding && (
          <div className="actions" style={{ marginTop: 0 }}>
            {active.length > 0 && (
              <>
                <button className="btn small" onClick={() => setExpandSignal({ open: true })}>Alle aufklappen</button>
                <button className="btn small" onClick={() => setExpandSignal({ open: false })}>Alle zuklappen</button>
              </>
            )}
            <button className="btn" onClick={addStandard}>Standardkomponenten ergänzen</button>
            <button className="btn primary" onClick={() => setAdding(true)}>Komponente hinzufügen</button>
          </div>
        )}
      </header>
      {error && <p className="error" role="alert">{error}</p>}

      {active.length > 0 && (
        <p className="rule-legend small">
          <span className="rule-kind kind-service">Warten</span> schmieren oder einstellen: <em>Gewartet</em>.{" "}
          <span className="rule-kind kind-check">Prüfen</span> ansehen oder messen: <em>Geprüft</em>.{" "}
          <span className="rule-kind kind-replace">Tauschen</span> Verschleißteil, das Intervall ist der Tauschzeitpunkt: <em>Zustand prüfen</em> oder <em>Teil getauscht</em>.{" "}
          Der rote Strich im Balken zeigt die nächste Sichtprüfung.
        </p>
      )}

      {adding && (
        <ComponentForm bikeId={bike.id} catalog={catalog} onCreated={() => { setAdding(false); load(); }} onCancel={() => setAdding(false)} />
      )}

      {active.length === 0 && !adding ? (
        <EmptyState
          title="Noch keine Komponenten"
          text="Füge Kette, Kassette, Bremsen und weitere Teile hinzu, damit BikeHelper den Verschleiß mitzählt. Reifen verwaltest du unter „Reifen“."
        >
          <div className="actions" style={{ justifyContent: "center" }}>
            <button className="btn primary" onClick={addStandard}>Standardkomponenten anlegen</button>
            <button className="btn" onClick={() => setAdding(true)}>Eigene Komponente anlegen</button>
          </div>
        </EmptyState>
      ) : (
        <div className="component-list">
          {active.map((c) => <ComponentCard key={c.id} comp={c} onChanged={load} expandSignal={expandSignal} />)}
        </div>
      )}

      {legacy.length > 0 && (
        <details className="howto legacy-tires">
          <summary>Frühere Reifen-Einträge ({legacy.length})</summary>
          <p className="muted small">
            Reifen laufen jetzt über die Reifensätze weiter oben. Diese Einträge zählen nicht mehr zur Wartung und lösen keine
            Meldungen aus. Du kannst sie löschen, sobald du die Reifensätze angelegt hast.
          </p>
          <div className="component-list">
            {legacy.map((c) => <ComponentCard key={c.id} comp={c} onChanged={load} expandSignal={expandSignal} />)}
          </div>
        </details>
      )}

      {retired.length > 0 && (
        <>
          <h2 className="section-title">Ausgemusterte Komponenten</h2>
          <div className="component-list">
            {retired.map((c) => <ComponentCard key={c.id} comp={c} onChanged={load} expandSignal={expandSignal} />)}
          </div>
        </>
      )}
    </>
  );
}
