import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const base = (k: string) => k.startsWith("sk_test_") ? "https://sandbox-api.saspay.me/api/v1" : "https://api.saspay.me/api/v1";
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function validSignature(raw: string, sig: string, ts: string, secret: string) {
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${ts}.${raw}`)));
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

const DW_FINANCE_API = "https://dw-finance-api.amosceaf.workers.dev";
async function reconcileDwFinancePayment(payment: any, key: string): Promise<boolean> {
  if (payment.statut === "paid" || !payment.session_id) return payment.statut === "paid";
  const response = await fetch(`${base(key)}/checkout-sessions/${payment.session_id}/status/`, { headers: { Authorization: `Bearer ${key}` } });
  if (!response.ok) return false;
  const payload = await response.json(), data = payload.data ?? payload;
  if (data.status === "PAID" && data.transaction_status === "SUCCESS") {
    const providerReference = String(data.transaction_id ?? data.transaction_reference ?? data.reference ?? payment.session_id);
    const callback = await fetch(`${DW_FINANCE_API}/api/subscription/confirm`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payment_reference: payment.payment_reference, callback_token: payment.callback_token, provider_reference: providerReference, amount: payment.amount_fcfa }),
    });
    if (!callback.ok) { console.error("dwfinance_activation_callback_failed", callback.status, await callback.text().catch(() => "")); return false; }
    await db.from("dw_finance_payments").update({ statut: "paid", provider_reference: providerReference, paid_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", payment.id).eq("statut", "pending");
    return true;
  }
  if (["FAILED", "CANCELLED", "EXPIRED"].includes(String(data.status))) await db.from("dw_finance_payments").update({ statut: "failed", updated_at: new Date().toISOString() }).eq("id", payment.id).eq("statut", "pending");
  return false;
}
async function reconcileDwFinancePayments(key: string) {
  const since = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
  const { data: payments, error } = await db.from("dw_finance_payments").select("*").eq("statut", "pending").gte("created_at", since).limit(200);
  if (error) { console.error("dwfinance_pending_lookup_failed", error.message); return; }
  for (const payment of payments ?? []) {
    try { await reconcileDwFinancePayment(payment, key); }
    catch (error) { console.error("dwfinance_payment_reconcile_failed", payment.payment_reference, error); }
  }
}

async function reconcile(commande: any, key: string) {
  const { data: sess } = await db.from("paiement_sessions").select("*").eq("commande_id", commande.id).eq("statut", "pending");
  for (const s of sess ?? []) {
    const r = await fetch(`${base(key)}/checkout-sessions/${s.session_id}/status/`, { headers: { Authorization: `Bearer ${key}` } });
    if (!r.ok) continue;
    const j = await r.json();
    const d = j.data ?? j;
    if (d.status === "PAID" && d.transaction_status === "SUCCESS") {
      await db.from("paiements").insert({ commande_id: commande.id, service_slug: commande.service_slug, montant_fcfa: s.montant_fcfa, fournisseur: "saaspay", reference: s.session_id, statut: "confirme" });
      await db.from("paiement_sessions").update({ statut: "paid" }).eq("id", s.id);
      await db.from("commandes").update({ paiement_statut: "paye" }).eq("id", commande.id);
      await db.from("commandes").update({ statut: "confirmee" }).eq("id", commande.id).eq("statut", "nouvelle");
    } else if (["FAILED", "CANCELLED", "EXPIRED"].includes(d.status)) {
      await db.from("paiement_sessions").update({ statut: "failed" }).eq("id", s.id);
    }
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method", { status: 405 });
  const key = Deno.env.get("SASPAY_SECRET_KEY");
  const secret = Deno.env.get("SASPAY_WEBHOOK_SECRET");
  if (!key || !secret) return new Response("not configured", { status: 503 });
  const raw = await req.text();
  const ok = await validSignature(raw, req.headers.get("x-webhook-signature") ?? "", req.headers.get("x-webhook-timestamp") ?? "", secret);
  if (!ok) return new Response("invalid signature", { status: 403 });
  let ev = "";
  try { ev = String(JSON.parse(raw).event ?? ""); } catch { return new Response("bad request", { status: 400 }); }
  if (ev.startsWith("transaction.")) {
    // Le webhook sert de déclencheur : l'état réel est toujours revérifié auprès de SasPay.
    const since = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    const { data: pend } = await db.from("paiement_sessions").select("commande_id").eq("statut", "pending").gte("created_at", since);
    const ids = [...new Set((pend ?? []).map((p: any) => p.commande_id))];
    for (const id of ids) {
      const { data: c } = await db.from("commandes").select("id, service_slug").eq("id", id).maybeSingle();
      if (c) await reconcile(c, key);
    }
    await reconcileDwFinancePayments(key);
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
});
