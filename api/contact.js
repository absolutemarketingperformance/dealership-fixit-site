// Handles every form on the site: contact, guest, sponsor, newsletter.
// Delivery options (set any that apply as Vercel env vars):
//   SUPABASE_URL + SUPABASE_SERVICE_KEY  -> inserts into table fixit_submissions
//   HUBSPOT_PORTAL_ID + HUBSPOT_FORM_GUID -> submits to a HubSpot form (email, firstname, lastname, company, phone, message)
//   HUBSPOT_TOKEN                          -> private app token; creates/updates the contact directly in the CRM with the subscriber flag
//   RESEND_API_KEY + NOTIFY_EMAIL          -> emails Jacob a copy
module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  // Bot check: the page script stamps the load time; a real person takes at least 2 seconds to fill a form.
  const loaded = Number(body.t);
  if (!loaded || Date.now() - loaded < 2000 || Date.now() - loaded > 6 * 3600 * 1000) {
    console.log("fixit_botcheck", JSON.stringify({ email: body.email, t: body.t }));
    return res.status(200).json({ message: "Thanks." });
  }
  delete body.t;

  const type = String(body.type || "contact").slice(0, 30);
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Please enter a valid email." });
  if (type !== "newsletter" && !String(body.message || body.pitch || body.name || "").trim()) return res.status(400).json({ error: "Please fill in the form." });

  const record = {
    type, email,
    name: clip(body.name, 120), company: clip(body.company, 120), phone: clip(body.phone, 40),
    role: clip(body.role, 120), topic: clip(body.topic, 200), message: clip(body.message || body.pitch, 4000),
    budget: clip(body.budget, 60), links: clip(body.links, 500), page: clip(body.page, 200),
    user_agent: clip(req.headers["user-agent"], 300), created_at: new Date().toISOString(),
    ip: clip(String(req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "").split(",")[0], 60),
    hutk: clip(body.hutk, 80)
  };

  const results = await Promise.allSettled([toSupabase(record), toHubSpot(record), toEmail(record), toHubSpotCrm(record)]);
  const delivered = results.some(r => r.status === "fulfilled" && r.value === true);
  const outcome = results.map((r, i) => ["supabase", "hubspot", "email", "hubspot_crm"][i] + ":" + (r.status === "fulfilled" ? (r.value ? "ok" : "skip") : "fail " + (r.reason && r.reason.message))).join(" ");
  console.log(delivered ? "fixit_submission_ok" : "fixit_submission", outcome, JSON.stringify({ type: record.type, email: record.email, page: record.page }));

  const msgs = {
    newsletter: "You are on the list. Watch for the next Rundown.",
    guest: "Got it. Jacob reviews guest pitches every week and will reach out if it is a fit.",
    sponsor: "Thanks. We will send the sponsor kit and open dates within two business days.",
    contact: "Got it. Thanks for reaching out, we will reply soon."
  };
  res.status(200).json({ message: msgs[type] || msgs.contact, delivered });
};

function clip(v, n) { return v == null ? null : String(v).trim().slice(0, n); }

async function toSupabase(r) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) return false;
  const res = await fetch(`${url}/rest/v1/fixit_submissions`, {
    method: "POST", headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify(r)
  });
  if (!res.ok) throw new Error("supabase " + res.status);
  return true;
}

async function toHubSpot(r) {
  const portal = process.env.HUBSPOT_PORTAL_ID, form = process.env.HUBSPOT_FORM_GUID;
  if (!portal || !form) return false;
  const [firstname, ...rest] = (r.name || "").split(" ");
  const base = [["email", r.email], ["firstname", firstname], ["lastname", rest.join(" ")], ["company", r.company], ["phone", r.phone]];
  if (r.type !== "newsletter") base.push(["message", `[${r.type}] ${r.topic || ""} ${r.message || ""}`.trim()]);
  // Tag the contact as a podcast subscriber. These properties may not exist yet; fall back to the plain submit if HubSpot rejects them.
  const tagged = base.concat([["dealership_fixit_subscriber", "true"], ["dealership_fixit_signup_source", `${r.type} form on ${r.page || "/"}`]]);
  const submit = async (pairs) => {
    const fields = pairs.filter(([, v]) => v).map(([name, value]) => ({ name, value }));
    // Real visitor IP + hubspotutk cookie keep HubSpot's spam filter from quietly dropping server-side submissions.
    const context = { pageUri: "https://dealershipfixit.com" + (r.page || "/"), pageName: "Dealership fiXit " + r.type };
    if (r.ip) context.ipAddress = r.ip;
    if (r.hutk) context.hutk = r.hutk;
    return fetch(`https://api.hsforms.com/submissions/v3/integration/submit/${portal}/${form}`, {
      method: "POST", headers: { "Content-Type": "application/json", "User-Agent": r.user_agent || "dealershipfixit.com" },
      body: JSON.stringify({ fields, context })
    });
  };
  let res = await submit(tagged);
  let variant = "tagged";
  if (res.status === 400) { res = await submit(base); variant = "base"; }
  const text = await res.text();
  console.log("hubspot_forms", res.status, variant, text.slice(0, 300));
  if (!res.ok) throw new Error("hubspot " + res.status + " " + text.slice(0, 200));
  return true;
}

// Direct CRM create/update with a private app token (HUBSPOT_TOKEN). Bypasses form spam filtering entirely.
async function toHubSpotCrm(r) {
  const token = process.env.HUBSPOT_TOKEN;
  if (!token) return false;
  const [firstname, ...rest] = (r.name || "").split(" ");
  const props = { email: r.email, dealership_fixit_subscriber: "true", dealership_fixit_signup_source: `${r.type} form on ${r.page || "/"}` };
  if (firstname) props.firstname = firstname;
  if (rest.length) props.lastname = rest.join(" ");
  if (r.company) props.company = r.company;
  if (r.phone) props.phone = r.phone;
  // Guest, sponsor and contact forms: keep the full message on the contact and flag it for follow-up.
  if (r.type !== "newsletter") {
    props.message = `[${r.type}${r.topic ? " / " + r.topic : ""}${r.role ? " / " + r.role : ""}${r.budget ? " / " + r.budget : ""}] ${r.message || ""}${r.links ? "\nLinks: " + r.links : ""}`.trim().slice(0, 65000);
    props.dealership_fixit_signup_source = `${r.type} form on ${r.page || "/"}`;
  }
  const H = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  let res = await fetch("https://api.hubapi.com/crm/v3/objects/contacts", { method: "POST", headers: H, body: JSON.stringify({ properties: props }) });
  if (res.status === 409) {
    const text = await res.text();
    const id = (text.match(/Existing ID:\s*(\d+)/) || [])[1];
    if (!id) throw new Error("hubspot_crm 409 no id");
    delete props.email;
    res = await fetch(`https://api.hubapi.com/crm/v3/objects/contacts/${id}`, { method: "PATCH", headers: H, body: JSON.stringify({ properties: props }) });
  }
  const text = await res.text();
  console.log("hubspot_crm", res.status, text.slice(0, 200));
  if (!res.ok) throw new Error("hubspot_crm " + res.status + " " + text.slice(0, 200));
  return true;
}

async function toEmail(r) {
  const key = process.env.RESEND_API_KEY, to = process.env.NOTIFY_EMAIL;
  if (!key || !to) return false;
  const labels = { newsletter: "New newsletter subscriber", guest: "Guest pitch", sponsor: "Sponsor inquiry", contact: "Contact form" };
  const esc = v => String(v).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const rows = [["Name", r.name], ["Email", r.email], ["Company", r.company], ["Phone", r.phone], ["Role", r.role], ["Reason / topic", r.topic], ["Budget", r.budget], ["Links", r.links], ["Page", r.page]].filter(([, v]) => v);
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:600px;color:#111">
    <h2 style="margin:0 0 4px;color:#DD039C">${labels[r.type] || "Form submission"}</h2>
    <p style="margin:0 0 16px;color:#666;font-size:13px">dealershipfixit.com &middot; ${new Date(r.created_at).toLocaleString("en-US", { timeZone: "America/Phoenix" })} AZ</p>
    <table style="border-collapse:collapse;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:6px 14px 6px 0;color:#666;vertical-align:top">${k}</td><td style="padding:6px 0"><b>${esc(v)}</b></td></tr>`).join("")}</table>
    ${r.message ? `<p style="margin:18px 0 6px;color:#666;font-size:13px">Message</p><div style="padding:14px;background:#f5f3fa;border-left:4px solid #5034D5;white-space:pre-wrap;font-size:15px">${esc(r.message)}</div>` : ""}
    <p style="margin:20px 0 0;font-size:13px;color:#666">Reply to this email to answer ${esc(r.name || r.email)} directly. Contact is tagged in HubSpot as a Dealership fiXit subscriber.</p>
  </div>`;
  const text = rows.map(([k, v]) => `${k}: ${v}`).join("\n") + (r.message ? `\n\nMessage:\n${r.message}` : "");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.FROM_EMAIL || "Dealership fiXit <onboarding@resend.dev>", to: [to], reply_to: r.email, subject: `${labels[r.type] || "Form"}: ${r.name || r.email}${r.company ? " (" + r.company + ")" : ""}`, html, text })
  });
  const body = await res.text();
  console.log("resend", res.status, body.slice(0, 200));
  if (!res.ok) throw new Error("resend " + res.status);
  return true;
}
