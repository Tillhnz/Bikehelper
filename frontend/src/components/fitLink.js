// Handy als zweite Kamera: Verbindungsaufbau zwischen Laptop und Handy.
// Der Server reicht nur die Verbindungsdaten durch; das Videobild läuft direkt von Gerät zu Gerät.
import { api, getToken } from "../api.js";

/** WebSocket zum Signalweg. Das Token geht als Unterprotokoll mit, nicht in der Adresse. */
export function openSignal(code, role, handlers = {}) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/api/fit/signal/${encodeURIComponent(code)}?role=${role}`,
    ["bearer", getToken() || ""]);
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    handlers.onMessage?.(msg);
  };
  ws.onopen = () => handlers.onOpen?.();
  ws.onerror = () => handlers.onError?.(new Error("Die Verbindung zum Server ist fehlgeschlagen."));
  ws.onclose = (e) => handlers.onClose?.(e);
  return {
    send: (msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); },
    close: () => { try { ws.close(); } catch { /* war schon zu */ } },
    get state() { return ws.readyState; },
  };
}

// Merkt sich, welchen Code dieses Gerät selbst gestartet hat, damit es sich nicht selbst zur Kamera einlädt.
export const OWN_LINK_KEY = "bh-fit-host-code";
export const markOwnLink = (code) => { try { sessionStorage.setItem(OWN_LINK_KEY, code); } catch { /* ohne Speicher */ } };

export const CLOSE_TEXT = {
  4401: "Nicht angemeldet. Melde dich auf diesem Gerät neu an.",
  4404: "Der Kopplungscode ist abgelaufen oder gehört zu einem anderen Konto. Starte die Kopplung am Laptop neu.",
  4409: "Es ist schon ein Gerät in dieser Rolle verbunden.",
};

export async function iceConfig() {
  try {
    const r = await api.get("/fit/ice");
    return { iceServers: r.ice_servers || [], sameNetworkOnly: r.same_network_only };
  } catch {
    return { iceServers: [], sameNetworkOnly: true };
  }
}

/**
 * Baut die Direktverbindung auf.
 * Das Handy (guest) hat das Bild und macht das Angebot, der Laptop (host) antwortet.
 */
export function connectPeer({ role, signal, stream, iceServers, onStream, onState }) {
  const pc = new RTCPeerConnection({ iceServers });
  let made = false;
  if (stream) for (const track of stream.getTracks()) pc.addTrack(track, stream);
  pc.onicecandidate = (e) => { if (e.candidate) signal.send({ type: "ice", candidate: e.candidate.toJSON() }); };
  pc.ontrack = (e) => onStream?.(e.streams[0]);
  pc.onconnectionstatechange = () => onState?.(pc.connectionState);

  async function offer() {
    if (made || role !== "guest") return;
    made = true;
    const sdp = await pc.createOffer({ offerToReceiveVideo: false });
    await pc.setLocalDescription(sdp);
    signal.send({ type: "offer", sdp: pc.localDescription.toJSON() });
  }

  async function handle(msg) {
    try {
      if (msg.type === "ready" && msg.peer) await offer();
      else if (msg.type === "offer" && role === "host") {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        signal.send({ type: "answer", sdp: pc.localDescription.toJSON() });
      } else if (msg.type === "answer" && role === "guest") {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      } else if (msg.type === "ice" && msg.candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
      } else if (msg.type === "bye") {
        onState?.("closed");
      }
    } catch (err) {
      onState?.("failed");
      throw err;
    }
  }

  return { pc, handle, close: () => { try { pc.close(); } catch { /* war schon zu */ } } };
}
