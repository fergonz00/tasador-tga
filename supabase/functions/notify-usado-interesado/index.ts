// Edge Function: notify-usado-interesado
//
// Clientes que esperan un usado: cuando entra uno que les puede servir, avisa
// por WhatsApp a Fer. AL CLIENTE NO SE LE MANDA NADA: le escribe Fer.
// Pedido de Fer el 11/12/2026 por Laura Comforte (queria un Cactus 2019 que se vendio).
//
// Que busca cada uno: tabla `usados_interesados` (activo=false corta los avisos).
// Universo: usados activos sin vender de Oversoft, a recibir o fisicos, alta <= 18
// meses, sin ocultos, vendidos ni reservados en `portal_usados`.
// Precio = override del portal o, si no hay, Oversoft. Sin precio, decide la toma
// (toma_max). Sin precio ni toma no avisa: vuelve a mirar en la corrida siguiente.
//
// Un aviso por (interesado, usadoid): tabla `usados_avisos_interesado`. La fila se
// graba ANTES de mandar, asi un error de base no repite el mensaje; si Meta
// rechaza el envio se borra y reintenta. Tope: TOPE_DIA por dia; el resto queda
// para el dia siguiente.
//
// La respuesta NO trae datos del cliente a proposito: la URL es publica.
// Modo: ?dry=1. pg_cron: "35 12-22 * * 1-6" = cada hora 9:35-19:35 AR, lun a sab.
// Deployar con --no-verify-jwt.

const META_API_URL = "https://graph.facebook.com/v25.0";
const TEMPLATE = "control_automatico_resultado";
const TOPE_DIA = 3;
const ANTIGUEDAD_MAX_MESES = 18;
const DESTINATARIOS = ["fngonzalez"];

type Env = { SUPABASE_URL: string; SERVICE_KEY: string; OV_URL: string; OV_KEY: string; WA_PHONE_ID: string; WA_TOKEN: string };

type OvsUsado = {
  usadoid: number; marca: string | null; modelo: string | null; anio: number | null; km: number | null;
  patente: string | null; preciodetoma: number | null; preciodeventa: number | null;
  fechadealta: string | null; recibida: boolean | null;
};

Deno.serve(async (req: Request) => {
  const dry = new URL(req.url).searchParams.get("dry") === "1";
  const env: Env = {
    SUPABASE_URL: Deno.env.get("SUPABASE_URL") ?? "",
    SERVICE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    OV_URL: (Deno.env.get("OVERSOFT_URL") ?? "").replace(/\/+$/, ""),
    OV_KEY: Deno.env.get("OVERSOFT_KEY") ?? "",
    WA_PHONE_ID: Deno.env.get("WA_TASADOR_PHONE_ID") ?? "",
    WA_TOKEN: Deno.env.get("WA_TASADOR_TOKEN") ?? "",
  };
  if (Object.values(env).some((v) => !v)) return json({ error: "faltan env vars" }, 500);
  try {
    return json(await procesar(env, dry));
  } catch (e) {
    console.error("notify-usado-interesado:", e);
    return json({ error: "fallo, ver logs" }, 500);
  }
});

async function procesar(env: Env, dry: boolean) {
  const hoy = fechaAR(new Date());
  const interesados = await sb(env, "usados_interesados?activo=is.true&select=*&order=id");
  if (!interesados.length) return { ok: true, interesados: 0 };

  const corte = new Date();
  corte.setMonth(corte.getMonth() - ANTIGUEDAD_MAX_MESES);
  const usados = await ov(env,
    "usados?select=usadoid,marca,modelo,anio,km,patente,preciodetoma,preciodeventa,fechadealta,recibida" +
    `&estado=eq.Activado&fechadeventa=is.null&fechadealta=gte.${corte.toISOString().slice(0, 10)}&order=usadoid&limit=500`) as OvsUsado[];
  if (!usados.length) return { ok: true, usados: 0 };

  const ids = usados.map((u) => u.usadoid).join(",");
  const portal = await sb(env, `portal_usados?usadoid=in.(${ids})&select=usadoid,precio_venta,oculto,vendido,reservado`);
  const pm = new Map(portal.map((p) => [Number(p.usadoid), p]));
  const hechos = await sb(env, `usados_avisos_interesado?usadoid=in.(${ids})&select=usadoid,interesado_id`);
  const ya = new Set(hechos.map((h) => `${h.interesado_id}|${h.usadoid}`));
  const deHoy = await sb(env, `usados_avisos_interesado?avisado_at=gte.${hoy}T03:00:00Z&select=id`);
  const cupo = Math.max(0, TOPE_DIA - deHoy.length);
  const [fer] = await padron(env);
  if (!fer) throw new Error("no encontre el WhatsApp del destinatario");

  // deno-lint-ignore no-explicit-any
  const cola: { i: any; u: OvsUsado; vars: string[] }[] = [];
  for (const i of interesados) {
    for (const u of usados) {
      if (ya.has(`${i.id}|${u.usadoid}`)) continue;
      const p = pm.get(u.usadoid) ?? {};
      if (p.oculto === true || p.vendido === true || p.reservado === true) continue;
      const anio = Number(u.anio) || 0;
      if (anio && anio < Number(i.anio_min)) continue; // sin anio cargado: avisa igual
      const precio = Number(p.precio_venta) > 0 ? Number(p.precio_venta) : Number(u.preciodeventa) || 0;
      const toma = Number(u.preciodetoma) || 0;
      if (precio > 0 ? precio > Number(i.precio_max) : !(toma > 0 && toma <= Number(i.toma_max))) continue;
      const datos = [
        u.recibida ? "ya esta en el salon" : "a recibir",
        Number(u.km) > 0 ? `${Number(u.km).toLocaleString("es-AR")} km` : "km sin cargar en Oversoft",
        precio > 0 ? `precio ${pesos(precio)}` : `todavia sin precio, toma ${pesos(toma)}`,
      ];
      if (!anio) datos.push("ojo: anio sin cargar");
      else if (anio >= Number(i.anio_preferido)) datos.push("es del anio que prefiere");
      cola.push({ i, u, vars: [
        primerNombre(fer.nombre), "clientes que esperan un usado",
        `entro ${descUnidad(u)} y le puede servir a ${i.nombre}`,
        `${datos.join(" - ")}. Busca: ${i.busca}`,
        `Escribile vos a ${i.nombre}, yo no le mande nada.`,
      ] });
    }
  }

  const resumen = { ok: true, hoy, interesados: interesados.length, usados: usados.length, coinciden: cola.map((c) => c.u.usadoid), cupo };
  if (dry) return { ...resumen, dry: true };

  const enviados: number[] = [];
  const errores: number[] = [];
  for (const c of cola.slice(0, cupo)) {
    const clave = `interesado_id=eq.${c.i.id}&usadoid=eq.${c.u.usadoid}`;
    await sb(env, "usados_avisos_interesado", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ interesado_id: c.i.id, usadoid: c.u.usadoid, unidad: descUnidad(c.u) }),
    });
    const r = await enviar(env, fer.telefono_wa, c.vars);
    if (r.ok) {
      enviados.push(c.u.usadoid);
      await sb(env, `usados_avisos_interesado?${clave}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ meta_id: r.meta_id }),
      });
    } else {
      console.error("envio", c.u.usadoid, JSON.stringify(r.error));
      errores.push(c.u.usadoid);
      await sb(env, `usados_avisos_interesado?${clave}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
    }
  }
  return { ...resumen, enviados, errores };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function descUnidad(u: OvsUsado) {
  const base = [String(u.marca ?? "").trim(), String(u.modelo ?? "").trim()].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  const anio = u.anio ? String(u.anio) : "";
  const nombre = anio && !/\b(19|20)\d{2}\b/.test(base) ? `${base} ${anio}` : base;
  const pat = String(u.patente ?? "").trim();
  return pat ? `${nombre} (${pat})` : nombre;
}

const pesos = (n: number) => `$${Math.round(n).toLocaleString("es-AR")}`;
const fechaAR = (d: Date) => new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
const primerNombre = (n: string) => (n || "").trim().split(/\s+/)[0] || "equipo";
const limpiar = (s: string) => String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{4,}/g, "   ").trim();

type Usuario = { usuario: string; nombre: string; telefono_wa: string };

async function padron(env: Env): Promise<Usuario[]> {
  const filas = await sb(env, `tasador_usuarios?usuario=in.(${DESTINATARIOS.map((u) => `"${u}"`).join(",")})&select=usuario,nombre,telefono_wa,activo`);
  return filas
    .filter((u: Record<string, unknown>) => u.activo !== false && u.telefono_wa)
    .map((u: Record<string, unknown>) => ({
      usuario: String(u.usuario), nombre: String(u.nombre || u.usuario),
      telefono_wa: String(u.telefono_wa).replace(/^\+/, "").replace(/[\s-]/g, ""),
    }));
}

async function enviar(env: Env, tel: string, vars: string[]) {
  try {
    const res = await fetch(`${META_API_URL}/${env.WA_PHONE_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.WA_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp", to: tel, type: "template",
        template: { name: TEMPLATE, language: { code: "es_AR" }, components: [{ type: "body", parameters: vars.map((t) => ({ type: "text", text: limpiar(t) })) }] },
      }),
    });
    const j = await res.json();
    if (res.ok && j.messages?.[0]) return { ok: true, meta_id: j.messages[0].id as string };
    return { ok: false, error: j.error || j };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

// deno-lint-ignore no-explicit-any
async function sb(env: Env, path: string, options: RequestInit & { headers?: Record<string, string> } = {}): Promise<any[]> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: { apikey: env.SERVICE_KEY, Authorization: `Bearer ${env.SERVICE_KEY}`, "Content-Type": "application/json", ...(options.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : [];
}

// deno-lint-ignore no-explicit-any
async function ov(env: Env, path: string): Promise<any[]> {
  const res = await fetch(`${env.OV_URL}/${path}`, { headers: { apikey: env.OV_KEY, Authorization: `Bearer ${env.OV_KEY}` } });
  if (!res.ok) throw new Error(`Oversoft ${res.status}: ${await res.text()}`);
  return await res.json();
}

// deno-lint-ignore no-explicit-any
function json(obj: any, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}
