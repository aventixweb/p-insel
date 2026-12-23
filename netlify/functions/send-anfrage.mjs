// netlify/functions/send-anfrage.mjs
// Sicherer Versand-Baustein für das Kontaktformular von p-insel.de.
// Nimmt die Formulardaten (JSON mit base64-kodierten Bildern) entgegen, prüft sie
// streng und verschickt EINE E-Mail an eine FESTE Adresse über den Dienst Resend.
//
// Sicherheit:
//  - Kein offenes Mail-Relay: Empfänger ist fix (Env MAIL_TO), nie vom Absender steuerbar.
//  - Honeypot + Ratenbegrenzung pro IP gegen Spam/Flut.
//  - Header-Injection unterbunden (Zeilenumbrüche raus), HTML escaped.
//  - Resend-API-Key nur aus Umgebungsvariable, nie im Code / nie an den Client.
//  - Nur POST, nur von der eigenen Domain (in Produktion), strenge Größen-/Mengenlimits.

export const config = { path: "/.netlify/functions/send-anfrage" };

const MAX_IMAGES      = 5;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;   // 5 MB je Bild (nach Komprimierung real ~0,5 MB)
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;   // 6 MB Summe (unter Netlify- und Resend-Grenzen)
const MAX_IDEE_LEN    = 5000;

// Best-effort-Ratenbegrenzer pro IP (nur innerhalb einer warmen Instanz, kein verteilter Zähler).
const RATE = new Map();
const RATE_WINDOW_MS = 10 * 60 * 1000;     // 10 Minuten
const RATE_MAX       = 20;                  // max. 20 pro IP/10 Min – bremst nur echte Fluten, nie normale Nutzung, Tests oder Wiederholungen

function clientIp(req, context) {
  return (context && context.ip) ||
    req.headers.get("x-nf-client-connection-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
}
function rateLimited(ip) {
  const now = Date.now();
  const arr = (RATE.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) { RATE.set(ip, arr); return true; }
  arr.push(now); RATE.set(ip, arr);
  if (RATE.size > 5000) {               // gelegentlich aufräumen
    for (const [k, v] of RATE) { if (!v.some(t => now - t < RATE_WINDOW_MS)) RATE.delete(k); }
  }
  return false;
}

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ESC[c]);
const oneLine = s => String(s == null ? "" : s).replace(/[\r\n]+/g, " ").trim(); // gegen Header-Injection
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

export default async (req, context) => {
  if (req.method !== "POST") return json(405, { ok: false, error: "method" });

  // Herkunft prüfen (Defense in Depth; der eigentliche Schutz ist fester Empfänger + Honeypot + Rate-Limit).
  // Exakter Host-Vergleich statt Teilstring (sonst rutschte z. B. "p-insel.de.fremde.example" durch).
  // Erlaubt sind nur echte p-insel-Hosts inkl. der Preview-/Branch-Domains dieses Projekts.
  // Fehlen BEIDE Header (manche iPhones/Datenschutz-Setups senden weder Origin noch Referer),
  // wird NICHT blockiert – sonst sperren wir genau die Nutzer aus, die wir schützen wollen;
  // Honeypot, Rate-Limit und fester Empfänger greifen dann weiterhin.
  const hostOf = v => { try { return new URL(v).host.toLowerCase(); } catch { return ""; } };
  const okHost = h => !!h && (
    h === "p-insel.de" || h === "www.p-insel.de" || h.endsWith(".p-insel.de") ||
    h === "p-insel.netlify.app" || h.endsWith(".p-insel.netlify.app") || h.endsWith("--p-insel.netlify.app")
  );
  const oHost = hostOf(req.headers.get("origin"));
  const rHost = hostOf(req.headers.get("referer"));
  if ((oHost || rHost) && !okHost(oHost) && !okHost(rHost)) {
    return json(403, { ok: false, error: "origin" });
  }

  let body;
  try { body = await req.json(); } catch { return json(400, { ok: false, error: "json" }); }

  // Honeypot: Bots füllen das versteckte Feld. Dann tun wir so, als sei alles gut, senden aber nichts.
  if (body._honey) return json(200, { ok: true });

  // Ratenbegrenzung pro IP
  if (rateLimited(clientIp(req, context))) return json(429, { ok: false, error: "rate" });

  // Pflichtfelder
  const name  = oneLine(body.name).slice(0, 200);
  const email = oneLine(body.email).slice(0, 200);
  const idee  = String(body.idee || "").slice(0, MAX_IDEE_LEN);
  if (!name || !idee) return json(400, { ok: false, error: "fields" });
  if (!EMAIL_RE.test(email)) return json(400, { ok: false, error: "email" });
  if (body.dsgvo !== true && body.dsgvo !== "true") return json(400, { ok: false, error: "dsgvo" });

  // Bilder prüfen und als Anhänge aufbereiten
  const imgs = Array.isArray(body.images) ? body.images : [];
  if (imgs.length > MAX_IMAGES) return json(400, { ok: false, error: "too_many" });
  let total = 0;
  const attachments = [];
  for (const im of imgs) {
    const b64 = im && typeof im.content === "string" ? im.content.replace(/\s/g, "") : "";
    if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return json(400, { ok: false, error: "img" });
    const bytes = Math.floor(b64.length * 3 / 4);
    if (bytes > MAX_IMAGE_BYTES) return json(400, { ok: false, error: "img_big" });
    total += bytes;
    if (total > MAX_TOTAL_BYTES) return json(400, { ok: false, error: "total_big" });
    let fn = oneLine(im.filename || "bild.jpg").slice(0, 120).replace(/[^\w.\- ]/g, "_");
    if (!/\.(jpe?g|png|heic|webp|gif)$/i.test(fn)) fn += ".jpg";
    attachments.push({ filename: fn, content: b64 });
  }

  // Weitere Felder (nur zur Anzeige in der Mail, escaped)
  const stammkunde   = oneLine(body.stammkunde).slice(0, 20);
  const stil         = oneLine(body.stil).slice(0, 60);
  const groesse      = oneLine(body.groesse).slice(0, 60);
  const koerperstelle = oneLine(body.koerperstelle).slice(0, 120);
  const wunschtermin = oneLine(body.wunschtermin).slice(0, 160);

  // Nur der geheime Schlüssel MUSS als Netlify-Umgebungsvariable gesetzt sein.
  // Empfänger und Absender sind vorbelegt, lassen sich aber per Env überschreiben.
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  const MAIL_TO   = process.env.MAIL_TO   || "terminwunsch123@p-insel.de";
  const MAIL_FROM = process.env.MAIL_FROM || "p-insel Tattoos <anfrage@p-insel.de>";
  if (!RESEND_API_KEY) {
    console.error("Konfiguration fehlt: RESEND_API_KEY nicht gesetzt");
    return json(500, { ok: false, error: "config" });
  }

  const row = (k, v) => `<tr><td style="padding:6px 12px 6px 0;color:#666;vertical-align:top"><b>${k}</b></td><td style="padding:6px 0">${v}</td></tr>`;
  const html =
    `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111">
      <h2 style="margin:0 0 12px">Neue Terminanfrage</h2>
      <table style="border-collapse:collapse">
        ${row("Name", esc(name))}
        ${row("E-Mail", esc(email))}
        ${stammkunde ? row("Schon mal da gewesen", esc(stammkunde)) : ""}
        ${stil ? row("Stil", esc(stil)) : ""}
        ${groesse ? row("Größe", esc(groesse)) : ""}
        ${koerperstelle ? row("Körperstelle", esc(koerperstelle)) : ""}
        ${wunschtermin ? row("Buchungsfenster", esc(wunschtermin)) : ""}
        ${row("Idee", esc(idee).replace(/\n/g, "<br>"))}
        ${row("Bilder", attachments.length + " im Anhang")}
      </table>
    </div>`;
  const text =
    `Neue Terminanfrage\n\n` +
    `Name: ${name}\nE-Mail: ${email}\n` +
    (stammkunde ? `Schon mal da gewesen: ${stammkunde}\n` : "") +
    (stil ? `Stil: ${stil}\n` : "") +
    (groesse ? `Größe: ${groesse}\n` : "") +
    (koerperstelle ? `Körperstelle: ${koerperstelle}\n` : "") +
    (wunschtermin ? `Buchungsfenster: ${wunschtermin}\n` : "") +
    `\nIdee:\n${idee}\n\nBilder im Anhang: ${attachments.length}`;

  const payload = {
    from: MAIL_FROM,
    to: [MAIL_TO],
    reply_to: email,
    subject: `Neue Terminanfrage${name ? " von " + name : ""} · p-insel Tattoos`,
    html,
    text,
    attachments
  };

  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "User-Agent": "p-insel-form/1.0"   // Resend verlangt einen User-Agent-Header
      },
      body: JSON.stringify(payload)
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => "");
      console.error("Resend-Fehler", r.status, detail.slice(0, 500));
      return json(502, { ok: false, error: "send" });
    }
    return json(200, { ok: true });
  } catch (e) {
    console.error("Versand-Ausnahme", e && e.message);
    return json(502, { ok: false, error: "send" });
  }
};
