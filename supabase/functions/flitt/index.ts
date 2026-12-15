// Flitt card payments for tsiali.com
//   POST {product_id, chart_key, back}  (signed-in user)  -> {url}
//   POST ?a=cb   Flitt server callback (JSON)                   -> 200
//   GET|POST ?a=ret&o=<order>&h=<page>  customer returns from Flitt -> 303 to the site
import { createClient } from "npm:@supabase/supabase-js@2";

const SITE = "https://tsiali.com/";
const TEST_MERCHANT = "1549901";
const MERCHANT = Deno.env.get("FLITT_MERCHANT_ID") ?? TEST_MERCHANT;
const SECRET = Deno.env.get("FLITT_SECRET") ?? "test";
const TEST = MERCHANT === TEST_MERCHANT;
const FN_URL = Deno.env.get("SUPABASE_URL")! + "/functions/v1/flitt";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

async function sha1(s: string) {
  const h = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Flitt signature: secret|values of non-empty params sorted by key (signature fields excluded)
export async function sign(params: Record<string, unknown>, secret = SECRET) {
  const vals = Object.keys(params)
    .filter((k) => k !== "signature" && k !== "response_signature_string")
    .sort()
    .map((k) => params[k])
    .filter((v) => v !== "" && v !== null && v !== undefined)
    .map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v)));
  return sha1([secret, ...vals].join("|"));
}

const WELCOME = ["asc_natal", "year", "marriage", "trials", "career"];

// same formula as the site (PW.price)
function priceOf(p: number, promo: { pct: number } | null) {
  if (!promo) return p;
  return Math.max(0.9, Math.round(p * (1 - promo.pct / 100)) - 0.1);
}

async function create(req: Request) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u } = await db.auth.getUser(jwt);
  const user = u?.user;
  if (!user) return json({ error: "auth" }, 401);
  if (TEST) {
    const { data: adm } = await db.from("admins").select("user_id").eq("user_id", user.id).maybeSingle();
    if (!adm) return json({ error: "not_live" }, 403);
  }
  const body = await req.json().catch(() => ({}));
  const pid = String(body.product_id ?? "");
  const gift = body.gift && typeof body.gift === "object" ? body.gift : null;
  const code = gift ? [...crypto.getRandomValues(new Uint8Array(10))].map((b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("") : "";
  const ck = gift ? "gift:" + code : String(body.chart_key ?? "");
  const back = /^[a-z_]{1,20}$/.test(String(body.back ?? "")) ? String(body.back) : "";
  if (!ck || ck.length > 300) return json({ error: "chart" }, 400);
  const { data: prod } = await db.from("products").select("id,title,price,active").eq("id", pid).maybeSingle();
  if (!prod || !prod.active) return json({ error: "product" }, 400);
  if (gift) {
    const clean = (v: unknown, n: number) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);
    const { error: ge } = await db.from("gifts").insert({
      code, buyer: user.id, product_id: pid, from_name: clean(gift.from, 40), to_name: clean(gift.to, 40), message: clean(gift.msg, 400),
    });
    if (ge) return json({ error: "db" }, 500);
  }
  const { data: pos } = await db.from("promos").select("id,pct,starts_at,ends_at,active,product_id");
  const now = Date.now();
  const live = (p: any) => p && p.active && Date.parse(p.starts_at) <= now && Date.parse(p.ends_at) > now;
  const promo = (pos ?? []).find((p: any) => p.product_id === pid && live(p)) ?? (pos ?? []).find((p: any) => p.id === "launch" && !p.product_id && live(p)) ?? null;
  let price = Math.round(priceOf(+prod.price, promo) * 100) / 100;
  // welcome offer: -20% on single analyses within 48h of signup, until the first paid purchase
  if (WELCOME.includes(pid) && !(promo && promo.product_id === pid)) {
    const ca = Date.parse(String(user.created_at ?? ""));
    if (ca && now < ca + 48 * 3600 * 1000) {
      const { count } = await db.from("purchases").select("id", { count: "exact", head: true }).eq("user_id", user.id).eq("status", "paid");
      if (!count) {
        const wp = Math.floor(+prod.price * 0.8 * 10 + 1e-9) / 10;
        if (wp < price) price = wp;
      }
    }
  }
  const amount = Math.round(price * 100); // tetri

  const { data: row, error } = await db
    .from("purchases")
    .insert({
      user_id: user.id, product_id: pid, chart_key: ck, amount: price, currency: "GEL",
      provider: TEST ? "flitt-test" : "flitt", status: "pending",
    })
    .select("id")
    .single();
  if (error || !row) return json({ error: "db" }, 500);
  const order_id = row.id;
  await db.from("purchases").update({ provider_ref: order_id }).eq("id", order_id);

  const r: Record<string, unknown> = {
    order_id,
    merchant_id: +MERCHANT,
    order_desc: "ციალი: " + prod.title,
    amount,
    currency: "GEL",
    lang: "ka",
    response_url: FN_URL + "?a=ret&o=" + order_id + (back ? "&h=" + back : ""),
    server_callback_url: FN_URL + "?a=cb",
    product_id: pid,
    lifetime: 3600,
    ...(user.email ? { sender_email: user.email } : {}),
  };
  r.signature = await sign(r);
  const res = await fetch("https://pay.flitt.com/api/checkout/url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request: r }),
  });
  const out = (await res.json().catch(() => ({})))?.response ?? {};
  if (out.response_status !== "success" || !out.checkout_url) {
    console.error("flitt create failed", JSON.stringify(out));
    await db.from("purchases").delete().eq("id", order_id).eq("status", "pending");
    return json({ error: "flitt", code: out.error_code ?? null }, 502);
  }
  return json({ url: out.checkout_url, order: order_id, ...(gift ? { code } : {}) });
}

// verify a Flitt result (callback or return) and mark the purchase paid
async function settle(p: Record<string, unknown>) {
  if (!p || !p.order_id || !p.signature) return "bad";
  if ((await sign(p)) !== String(p.signature)) return "sig";
  if (String(p.merchant_id) !== MERCHANT) return "merchant";
  const { data: row } = await db.from("purchases").select("id,amount,status").eq("id", String(p.order_id)).maybeSingle();
  if (!row) return "order";
  if (p.order_status !== "approved") return String(p.order_status ?? "unknown");
  if (Math.round(+row.amount * 100) !== +String(p.amount) || String(p.currency) !== "GEL") return "amount";
  if (row.status !== "paid") {
    await db.from("purchases").update({ status: "paid", provider_ref: String(p.payment_id ?? p.order_id) })
      .eq("id", row.id).eq("status", "pending");
  }
  return "paid";
}

async function readParams(req: Request): Promise<Record<string, unknown>> {
  if (req.method !== "POST") return {};
  const ct = req.headers.get("content-type") ?? "";
  const txt = await req.text();
  if (ct.includes("json")) {
    try { const j = JSON.parse(txt); return j.response ?? j; } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(txt));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const a = url.searchParams.get("a");
  try {
    if (a === "cb") {
      const r = await settle(await readParams(req));
      console.log("flitt callback", r);
      return new Response("OK", { status: 200 });
    }
    if (a === "ret") {
      const o = url.searchParams.get("o") ?? "";
      const h = url.searchParams.get("h") ?? "";
      const p = await readParams(req);
      if (p.order_id) console.log("flitt return", await settle(p).catch(() => "err"));
      return new Response(null, {
        status: 303,
        headers: { Location: SITE + "?paid=" + encodeURIComponent(o) + (/^[a-z_]{1,20}$/.test(h) ? "#" + h : "") },
      });
    }
    if (req.method === "POST") return await create(req);
    return json({ error: "method" }, 405);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
});
