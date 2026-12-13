import { createClient } from "npm:@supabase/supabase-js@2";

const SITE = Deno.env.get("SITE_URL") ?? "https://amosceaf.github.io/Digital-WORLD/";
const cors = {
  "Access-Control-Allow-Origin": new URL(SITE).origin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const base = (k: string) => k.startsWith("sk_test_") ? "https://sandbox-api.saspay.me/api/v1" : "https://api.saspay.me/api/v1";

const DW_FINANCE_API = "https://dw-finance-api.amosceaf.workers.dev";
const DW_FINANCE_APP = Deno.env.get("DW_FINANCE_APP_URL") ?? "https://dw-finance.pages.dev/";
const DW_FINANCE_PRICES: Record<number, number> = { 1: 6000, 3: 18000, 6: 33000, 12: 66000 };
async function verifyDwFinanceUser(authorization: string, companyId: string, email: string) {
  if (!authorization.startsWith("Bearer ")) return null;
  const response = await fetch(`${DW_FINANCE_API}/api/auth/me`, { headers: { Authorization: authorization, Accept: "application/json" } });
  if (!response.ok) return null;
  const identity = await response.json();
  if (String(identity.company?.id) !== companyId || String(identity.user?.email || "").toLowerCase() !== email) return null;
  return identity;
}
async function reconcileDwFinancePayment(payment: any, key: string): Promise<boolean> {
  if (payment.statut === "paid") return true;
  if (!payment.session_id) return false;
  const response = await fetch(`${base(key)}/checkout-sessions/${payment.session_id}/status/`, { headers: { Authorization: `Bearer ${key}` } });
  if (!response.ok) return false;
  const payload = await response.json();
  const data = payload.data ?? payload;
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
  if (["FAILED", "CANCELLED", "EXPIRED"].includes(String(data.status))) {
    await db.from("dw_finance_payments").update({ statut: "failed", updated_at: new Date().toISOString() }).eq("id", payment.id).eq("statut", "pending");
  }
  return false;
}

// Vérifie auprès de SasPay (jamais confiance au navigateur) et enregistre le paiement.
async function reconcile(commande: any, key: string): Promise<boolean> {
  const { data: sess } = await db.from("paiement_sessions").select("*").eq("commande_id", commande.id).eq("statut", "pending");
  let paid = false;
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
      paid = true;
    } else if (["FAILED", "CANCELLED", "EXPIRED"].includes(d.status)) {
      await db.from("paiement_sessions").update({ statut: "failed" }).eq("id", s.id);
    }
  }
  return paid;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "methode" }, 405);
  const key = Deno.env.get("SASPAY_SECRET_KEY");
  if (!key) return json({ error: "paiement_non_configure" }, 503);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "requete" }, 400); }
  if (body.action === "dwfinance_create" || body.action === "dwfinance_verify") {
    const paymentReference = String(body.payment_reference ?? "");
    const email = String(body.email ?? "").trim().toLowerCase().slice(0, 200);
    const companyId = String(body.company_id ?? "");
    const identity = await verifyDwFinanceUser(req.headers.get("authorization") ?? "", companyId, email);
    if (!identity || !/^[0-9a-f-]{36}$/i.test(paymentReference)) return json({ error: "session_dwfinance_invalide" }, 401);
    const { data: existing, error: lookupError } = await db.from("dw_finance_payments").select("*").eq("payment_reference", paymentReference).eq("company_id", companyId).maybeSingle();
    if (lookupError) return json({ error: "paiement_indisponible" }, 503);
    if (body.action === "dwfinance_verify") {
      if (!existing) return json({ error: "paiement_introuvable" }, 404);
      const paid = await reconcileDwFinancePayment(existing, key);
      return json({ paid: paid || existing.statut === "paid", status: paid ? "paid" : existing.statut });
    }
    const months = Number(body.months), amount = DW_FINANCE_PRICES[months], callbackToken = String(body.callback_token ?? "");
    if (!amount || Number(body.amount) !== amount || !/^[a-f0-9]{64}$/i.test(callbackToken)) return json({ error: "formule_ou_montant_invalide" }, 400);
    if (existing) {
      if (existing.statut === "paid") return json({ error: "deja_paye" }, 409);
      if (existing.callback_token !== callbackToken || Number(existing.amount_fcfa) !== amount || Number(existing.duration_months) !== months || existing.email !== email) return json({ error: "reference_de_paiement_invalide" }, 409);
      if (existing.checkout_url && existing.statut === "pending") return json({ checkout_url: existing.checkout_url, payment_reference: paymentReference });
    } else {
      const { error: insertError } = await db.from("dw_finance_payments").insert({
        payment_reference: paymentReference, callback_token: callbackToken, company_id: companyId, email,
        company_name: String(identity.company.name || "Entreprise DW Finance").slice(0, 160),
        duration_months: months, amount_fcfa: amount, statut: "pending",
      });
      if (insertError) return json({ error: "creation_paiement_impossible" }, 503);
    }
    const response = await fetch(`${base(key)}/checkout-sessions/`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: `${amount}.00`, currency: "XOF", country: "CI",
        description: `Abonnement DW Finance - ${months} mois - ${paymentReference.slice(0, 8)}`,
        customer_email: email, customer_name: String(identity.user.full_name || identity.company.name || "Client DW Finance"),
        return_url: `${DW_FINANCE_APP}?payment=return&ref=${encodeURIComponent(paymentReference)}`,
      }),
    });
    const payload = await response.json().catch(() => ({})), data = payload.data ?? payload;
    if (!response.ok || !data.checkout_url || !data.id || !String(data.checkout_url).startsWith("https://")) {
      console.error("dwfinance_saspay_create_failed", response.status, JSON.stringify(payload).slice(0, 300));
      await db.from("dw_finance_payments").update({ statut: "failed", updated_at: new Date().toISOString() }).eq("payment_reference", paymentReference).eq("statut", "pending");
      return json({ error: "creation_session_saspay_impossible" }, 502);
    }
    const { error: updateError } = await db.from("dw_finance_payments").update({ session_id: String(data.id), checkout_url: String(data.checkout_url), updated_at: new Date().toISOString() }).eq("payment_reference", paymentReference).eq("statut", "pending");
    if (updateError) return json({ error: "enregistrement_session_impossible" }, 503);
    return json({ checkout_url: data.checkout_url, payment_reference: paymentReference });
  }

  const numero = String(body.numero ?? "").trim().toUpperCase().slice(0, 40);
  const email = String(body.email ?? "").trim().toLowerCase().slice(0, 200);
  if (!numero || !email) return json({ error: "requete" }, 400);

  const { data: c } = await db.from("commandes")
    .select("id, numero, montant_du, paiement_statut, service_slug, clients!inner(nom, email)")
    .eq("numero", numero).eq("clients.email", email).maybeSingle();
  if (!c) return json({ error: "introuvable" }, 404);

  if (body.action === "verify") {
    const paid = await reconcile(c, key);
    return json({ paye: paid || c.paiement_statut === "paye" });
  }
  if (body.action !== "create") return json({ error: "requete" }, 400);

  if (await reconcile(c, key) || c.paiement_statut === "paye") return json({ error: "deja_paye" }, 409);
  if (!c.montant_du) return json({ error: "pas_de_montant" }, 422);

  // Réutilise une session récente (évite les doublons en cas de double clic)
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data: ex } = await db.from("paiement_sessions").select("checkout_url").eq("commande_id", c.id).eq("statut", "pending").gte("created_at", since).limit(1);
  if (ex && ex.length) return json({ checkout_url: ex[0].checkout_url });

  const r = await fetch(`${base(key)}/checkout-sessions/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      amount: `${c.montant_du}.00`, currency: "XOF", country: "CI",
      description: `Commande ${c.numero} - DIGITAL WORLD`,
      customer_email: email, customer_name: (c as any).clients.nom,
      return_url: `${SITE}?cmd=${encodeURIComponent(c.numero)}#suivi`,
    }),
  });
  const j = await r.json().catch(() => ({}));
  const d = j.data ?? j;
  if (!r.ok || !d.checkout_url || !d.id || !String(d.checkout_url).startsWith("https://")) {
    console.error("saspay_create_failed", r.status, JSON.stringify(j).slice(0, 300));
    return json({ error: "fournisseur" }, 502);
  }
  await db.from("paiement_sessions").insert({ commande_id: c.id, session_id: String(d.id), checkout_url: d.checkout_url, montant_fcfa: c.montant_du });
  return json({ checkout_url: d.checkout_url });
});
