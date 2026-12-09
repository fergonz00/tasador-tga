// Edge Function: control-envialosimple
//
// Vigia de la cuenta de mail masivo (EnvialoSimple, mkt@titovw.com.ar, prepaga).
// Nace del 9-dic-2026: la cuenta se quedo en 0 envios el 4/12 a mitad de la
// campania de service (747 sin salir) y la prueba del mailing a empresas quedo
// "pausada" con 0 destinatarios. EnvialoSimple no avisa a nadie: la campania
// simplemente se queda quieta.
//
// Pedido de Fer (9-dic-2026): "cuando no tenga creditos o no se envie necesito
// q me avises x mail a mi y a matias y x cel a los dos" · "menos de 500 avisa".
//
// Corre por pg_cron cada hora. Avisa si:
//   sin_envios     la cuenta tiene 0 envios
//   pocos_envios   quedan menos de MINIMO (500)
//   pausada|<id>   una campania que arranco en los ultimos DIAS_CAMPANIAS dias
//                  quedo pausada (es lo que hace EnvialoSimple sin envios)
//   lectura        no se pudo leer la cuenta (callar seria igual que estar muerto)
//
// Aviso: mail (Gmail SMTP, GMAIL_USER) + WhatsApp (notify-ml-excepciones, tipo
// "resultado") a Fer y Matias. Lo nuevo sale al toque; lo que sigue igual se
// repite cada REAVISO_HORAS. De noche (23 a 8 AR) no manda: queda para la
// primera corrida de la manana. Cuando se arregla, la fila se borra sola.
// Estado en `envialosimple_vigia` (una fila por problema).
//
// Deployar SIEMPRE con --no-verify-jwt: el pg_cron la llama sin header de auth.
//   supabase functions deploy control-envialosimple --no-verify-jwt
//
// A mano:  ?dry=1      corre todo y dice que avisaria, sin mandar ni escribir
//          ?simular=1  agrega un problema inventado (para probar el aviso)
//          ?solo=TEL   WhatsApp solo a ese numero y mail solo a Fer, sin sellar
//          ?forzar=1   ignora el horario nocturno y lo ya avisado

import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const API = "https://api.esmsv.com/v1/";
const MINIMO = 500;
const DIAS_CAMPANIAS = 30;
// Campanias pausadas A PROPOSITO, que no hay que reanudar nunca. 290 = mailing
// corporativo dic-26: salio entero y un segundo envio duplicado se freno sin
// saldo (9-12-2026); reanudarla le mandaria el mail de nuevo a 132 empresas.
// Se deja (no se borra) para no perder sus estadisticas de apertura y clics.
const IGNORAR = new Set([290]);
const REAVISO_HORAS = 24;
const DESTINATARIOS = ["fngonzalez", "mlubrano"];
const CONTROL = "mail masivo (EnvialoSimple)";
const PANEL = "https://login.envialosimple.com/es/campaigns";

type Problema = { clave: string; texto: string };

Deno.serve(async (req: Request) => {
  const URL_ = Deno.env.get("SUPABASE_URL")!;
  const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const ES_KEY = Deno.env.get("ENVIALOSIMPLE_API_KEY");
  const p = new URL(req.url).searchParams;
  const dry = p.get("dry") === "1";
  const simular = p.get("simular") === "1";
  const forzar = p.get("forzar") === "1";
  const solo = p.get("solo");

  const problemas: Problema[] = [];
  const lecturas: Record<string, unknown> = {};

  try {
    if (!ES_KEY) throw new Error("falta el secret ENVIALOSIMPLE_API_KEY");
    const perfil = await es(ES_KEY, "administrator/profile", "GET");
    const creditos = Number(perfil?.data?.subscription?.Credits);
    if (!Number.isFinite(creditos)) throw new Error("la cuenta no devolvio el saldo de envios");
    lecturas.envios_disponibles = creditos;

    const r = await es(ES_KEY, "campaign/getAll", "POST", { page: 1, limit: 50 });
    const camps = (r?.data?.data ?? []) as any[];
    const corte = Date.now() - DIAS_CAMPANIAS * 86400000;
    const pausadas = camps.filter((c) =>
      c.status === "Paused" && !IGNORAR.has(Number(c.id)) && c.start_date && Date.parse(c.start_date.replace(" ", "T") + "-03:00") > corte
    );
    lecturas.pausadas = pausadas.map((c) => `${c.id} ${arreglar(c.name)}`);

    if (creditos <= 0) {
      problemas.push({ clave: "sin_envios", texto: "La cuenta se quedo SIN envios (0 disponibles): no sale ningun mail hasta comprar." });
    } else if (creditos < MINIMO) {
      problemas.push({ clave: "pocos_envios", texto: `Quedan solo ${fmt(creditos)} envios (el minimo es ${MINIMO}). Conviene comprar antes de la proxima campania.` });
    }
    for (const c of pausadas) {
      const total = Number(c.recipients_count) || 0;
      problemas.push({
        clave: `pausada|${c.id}`,
        texto: `La campania "${arreglar(c.name)}" (ID ${c.id}, arranco ${c.start_date.slice(0, 16)}${total ? `, ${fmt(total)} contactos` : ""}) esta PAUSADA y no sale${creditos <= 0 ? " por falta de envios" : ""}.`,
      });
    }
  } catch (e) {
    problemas.push({ clave: "lectura", texto: `No pude leer la cuenta de EnvialoSimple: ${corto(e)}` });
  }

  if (simular) problemas.push({ clave: "simulado", texto: "PRUEBA: problema inventado para probar este aviso." });

  // Que toca avisar: lo nuevo, y lo viejo cada REAVISO_HORAS.
  const estado = dry ? [] : await rest(URL_, KEY, "envialosimple_vigia?select=clave,avisado_at");
  const ultimo = new Map(estado.map((e: any) => [e.clave, e.avisado_at ? new Date(e.avisado_at).getTime() : 0]));
  const avisar = problemas.filter((x) => {
    if (forzar || solo || simular) return true;
    const t = ultimo.get(x.clave);
    return !t || Date.now() - t > REAVISO_HORAS * 3600000;
  });

  const horaAR = (new Date().getUTCHours() + 21) % 24;
  const deNoche = horaAR >= 23 || horaAR < 8;
  let envio: Record<string, unknown> | null = null;

  if (avisar.length && !dry && (!deNoche || forzar || solo)) {
    const destinos = await rest(URL_, KEY,
      `tasador_usuarios?usuario=in.(${DESTINATARIOS.join(",")})&activo=eq.true&select=usuario,nombre,email`);
    const mails = solo
      ? destinos.filter((d: any) => d.usuario === "fngonzalez").map((d: any) => d.email).filter(Boolean)
      : destinos.map((d: any) => d.email).filter(Boolean);
    const resumen = avisar.length === 1 ? avisar[0].texto : `${avisar.length} problemas con el mail masivo`;
    envio = {
      mail: await mandarMail(mails, avisar, lecturas),
      whatsapp: await mandarWA(URL_, {
        tipo: "resultado",
        control: CONTROL,
        resumen: resumen.slice(0, 200),
        detalle: avisar.map((x) => x.texto).join(" // ").slice(0, 900),
        accion: "Comprar envios o revisar la campania en el panel de EnvialoSimple (usuario mkt@titovw.com.ar).",
        cantidad: String(avisar.length),
        usuarios: DESTINATARIOS.join(","),
        ...(solo ? { solo: solo.replace(/\D/g, "") } : {}),
      }),
    };
  }

  // Sellar: solo si salio algo de verdad, y nunca en pruebas.
  if (!dry && !solo && !simular) {
    const salio = envio && ((envio.mail as any)?.ok || (envio.whatsapp as any)?.ok);
    const filas = problemas.map((x) => ({
      clave: x.clave,
      detalle: x.texto,
      ...(salio && avisar.some((a) => a.clave === x.clave) ? { avisado_at: new Date().toISOString() } : {}),
    }));
    if (filas.length) {
      await rest(URL_, KEY, "envialosimple_vigia?on_conflict=clave", "POST", filas,
        "resolution=merge-duplicates,return=minimal");
    }
    // Lo que ya no pasa se borra: si vuelve, es nuevo y avisa al toque.
    const vivas = problemas.map((x) => `"${x.clave}"`).join(",");
    await rest(URL_, KEY, `envialosimple_vigia${vivas ? `?clave=not.in.(${vivas})` : "?clave=neq.__"}`, "DELETE");
  }

  return json({ dry, deNoche, problemas, avisados: avisar.map((x) => x.clave), envio, lecturas });
});

async function es(key: string, path: string, method: string, body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: key, Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Mozilla/5.0" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const txt = await res.text();
  if (!res.ok) throw new Error(`${path} HTTP ${res.status} ${txt.slice(0, 120)}`);
  return JSON.parse(txt);
}

async function mandarMail(to: string[], avisar: Problema[], lecturas: Record<string, unknown>) {
  const user = Deno.env.get("GMAIL_USER");
  const pass = Deno.env.get("GMAIL_APP_PASSWORD");
  if (!user || !pass) return { ok: false, error: "faltan GMAIL_USER / GMAIL_APP_PASSWORD" };
  if (!to.length) return { ok: false, error: "sin mails de destino" };
  const disp = lecturas.envios_disponibles;
  const asunto = avisar.some((x) => x.clave === "sin_envios" || x.clave.startsWith("pausada"))
    ? "⚠️ Mail masivo frenado: EnvialoSimple sin envios"
    : "Aviso: mail masivo (EnvialoSimple)";
  const lineas = avisar.map((x) => `- ${x.texto}`).join("\n");
  const texto = `${lineas}\n\nEnvios disponibles ahora: ${disp ?? "no se pudo leer"}.\n` +
    `Panel: ${PANEL} (usuario mkt@titovw.com.ar).\n\n` +
    `Este aviso lo manda el control automatico cada vez que aparece un problema y lo repite una vez por dia hasta que se resuelva.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a">
<p><b>Control automatico del mail masivo (EnvialoSimple)</b></p>
<ul>${avisar.map((x) => `<li>${esc(x.texto)}</li>`).join("")}</ul>
<p>Envios disponibles ahora: <b>${esc(String(disp ?? "no se pudo leer"))}</b>.</p>
<p><a href="${PANEL}">Abrir el panel</a> (usuario mkt@titovw.com.ar).</p>
<p style="color:#777;font-size:12px">Sale cada vez que aparece un problema y se repite una vez por dia hasta que se resuelva.</p></div>`;
  const client = new SMTPClient({
    connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: user, password: pass.replace(/\s/g, "") } },
  });
  try {
    await client.send({ from: `Control automatico TGA <${user}>`, to, subject: asunto, content: texto, html });
    await client.close();
    return { ok: true, a: to };
  } catch (e) {
    try { await client.close(); } catch (_) { /* nada */ }
    return { ok: false, error: corto(e) };
  }
}

async function mandarWA(url: string, body: Record<string, unknown>) {
  const secret = Deno.env.get("STOCK_NOTIF_SECRET");
  if (!secret) return { ok: false, error: "falta STOCK_NOTIF_SECRET" };
  try {
    const res = await fetch(`${url}/functions/v1/notify-ml-excepciones`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-stock-secret": secret },
      body: JSON.stringify(body),
    });
    const j = await res.json().catch(() => null);
    const enviados = Array.isArray(j?.enviados) ? j.enviados.length : Number(j?.enviados ?? 0) || 0;
    // En modo prueba (`solo`) notify-ml-excepciones devuelve { prueba, ok } en vez de { enviados }.
    return { ok: res.ok && (enviados > 0 || j?.ok === true), enviados, respuesta: j };
  } catch (e) {
    return { ok: false, error: corto(e) };
  }
}

async function rest(url: string, key: string, path: string, method = "GET", body?: unknown, prefer?: string) {
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json",
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path.split("?")[0]} ${res.status} ${(await res.text()).slice(0, 200)}`);
  return method === "GET" ? await res.json() : null;
}

// La API devuelve algunos nombres en doble UTF-8 ("Â¡Veni"): se deshace si se puede.
function arreglar(s: string): string {
  try { return /[ÂÃ]/.test(s) ? decodeURIComponent(escape(s)) : s; } catch { return s; }
}
const fmt = (n: number) => n.toLocaleString("es-AR");
const corto = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 160);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
