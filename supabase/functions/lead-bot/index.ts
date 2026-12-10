// The lead bot's front door. Deploy with:  supabase functions deploy lead-bot --no-verify-jwt
//
// Routes (all under https://<project>.supabase.co/functions/v1/lead-bot/...):
//   sms         Twilio: a text came in to the business number
//   voice       Twilio: a call came in; ring Callum's mobile
//   voice-done  Twilio: the ring finished; text back if nobody answered
//   form        Your website's enquiry form posts here
//   photos      The customer's photo upload page (photos.html) reads and posts here
//   send        The app: Callum replies to a customer
//   start       The app: start the bot on an existing lead
//
// Secrets: see ../_shared/bot.ts.

import {
  addMessage, botTurn, db, e164, env, findConv, findCustomer, incomingText, isExisting, isUkMobile, later,
  missedCall, notifyOwner, OWNER, saveCustomer, sendToCustomer, settings, startLead, updateConv,
  type Conv, type Customer,
} from "../_shared/bot.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });
const twiml = (inner = "") => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`, { headers: { "Content-Type": "text/xml" } });
const xml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]!));
const base = () => `${env("SUPABASE_URL")}/functions/v1/lead-bot`;

/* ---------- Twilio signature (https://www.twilio.com/docs/usage/webhooks/webhooks-security) ---------- */
async function fromTwilio(req: Request, route: string, params: URLSearchParams) {
  const sig = req.headers.get("x-twilio-signature") ?? "";
  if (!sig || !env("TWILIO_AUTH_TOKEN")) return false;
  const search = new URL(req.url).search;
  const urls = [`${base()}/${route}${search}`, req.url.replace(/^http:/, "https:")];
  const keys = [...new Set(params.keys())].sort();
  const tail = keys.map((k) => k + params.getAll(k).join("")).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env("TWILIO_AUTH_TOKEN")), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  for (const u of urls) {
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(u + tail)));
    if (btoa(String.fromCharCode(...mac)) === sig) return true;
  }
  return false;
}

/* ---------- calls ---------- */
const SORRY = `<Say voice="Polly.Amy" language="en-GB">Sorry, we can't take your call right now. We'll send you a text in a moment.</Say><Hangup/>`;
const SORRY_LANDLINE = `<Say voice="Polly.Amy" language="en-GB">Sorry, we can't take your call right now. We'll call you back as soon as we can.</Say><Hangup/>`;

async function voice(p: URLSearchParams) {
  const from = e164(p.get("From") || ""), sid = p.get("CallSid") || "";
  const s = await settings();
  const since = new Date(Date.now() - 90_000).toISOString();
  const { data: ringing } = await db.from("calls").select("call_sid").eq("user_id", OWNER()).eq("status", "ringing").gte("created_at", since).neq("call_sid", sid).limit(5);
  // Our own forward bouncing back from Callum's mobile divert (with the caller's number, or his own if the
  // network swaps it): refuse it, so the first ring counts as missed and the caller gets a text.
  const looped = (ringing ?? []).length > 0 && (from === s.ownerMobile || await ringingFrom(from, since, sid));
  if (looped || from === e164(env("TWILIO_NUMBER"))) return twiml(`<Reject reason="busy"/>`);
  if (from && from === s.ownerMobile) {
    return twiml(`<Say voice="Polly.Amy" language="en-GB">This is your C T M business line. The bot is ${s.paused ? "paused" : "on"}.</Say><Hangup/>`);
  }
  await db.from("calls").upsert({ call_sid: sid, user_id: OWNER(), from_number: from, status: "ringing" });
  const diverted = e164(p.get("ForwardedFrom") || "") === s.ownerMobile && !!s.ownerMobile;
  if (!s.ownerMobile || diverted) return missed(sid, from);
  return twiml(`<Dial timeout="${s.ringSeconds}" answerOnBridge="true" callerId="${xml(from || env("TWILIO_NUMBER"))}" action="${xml(base() + "/voice-done")}"><Number>${xml(s.ownerMobile)}</Number></Dial>`);
}
async function ringingFrom(from: string, since: string, sid: string) {
  const { data } = await db.from("calls").select("call_sid").eq("user_id", OWNER()).eq("from_number", from).eq("status", "ringing").gte("created_at", since).neq("call_sid", sid).limit(1);
  return !!data?.length;
}
async function voiceDone(p: URLSearchParams) {
  const status = p.get("DialCallStatus") || "", sid = p.get("CallSid") || "";
  if (status === "completed" || status === "answered") {
    await db.from("calls").update({ status: "answered" }).eq("call_sid", sid);
    return twiml("<Hangup/>");
  }
  return missed(sid, e164(p.get("From") || ""));
}
async function missed(sid: string, from: string) {
  await db.from("calls").update({ status: "missed" }).eq("call_sid", sid);
  later(missedCall(from));
  return twiml(isUkMobile(from) ? SORRY : SORRY_LANDLINE);
}

/* ---------- website form ---------- */
async function form(req: Request) {
  const type = req.headers.get("content-type") || "";
  let f: Record<string, string> = {};
  if (type.includes("json")) f = await req.json().catch(() => ({}));
  else (await req.formData().catch(() => new FormData())).forEach((v, k) => { if (typeof v === "string") f[k] = v; });
  const pick = (...keys: string[]) => { for (const k of keys) if (f[k]) return String(f[k]).trim().slice(0, 500); return ""; };
  const done = () => {
    const to = pick("redirect", "_next");
    return /^https:\/\//.test(to) ? Response.redirect(to, 303) : json({ ok: true });
  };
  if (pick("website", "company_url", "_gotcha")) return done(); // honeypot: bots fill hidden fields

  const phone = e164(pick("phone", "phone_number", "mobile", "tel"));
  if (phone.length < 11) return json({ error: "Please enter a phone number." }, 400);
  const now = new Date().toISOString();
  const old = await findCustomer(phone);
  if (isExisting(old)) {
    const s = await settings();
    await notifyOwner(s, `CTM: website enquiry from existing customer ${old!.name} ${old!.phone}: ${pick("service")} ${pick("message", "notes")}`.trim());
    return done();
  }
  const c: Customer = Object.assign(old ?? { id: "lead-" + crypto.randomUUID(), stage: "lead", createdAt: now }, {
    leadDate: now.slice(0, 10),
    name: pick("name", "full_name") || old?.name || "Website lead",
    phone: pick("phone", "phone_number", "mobile", "tel"),
    email: pick("email") || old?.email || "",
    address: pick("address", "street_address") || old?.address || "",
    postcode: (pick("postcode", "post_code") || old?.postcode || "").toUpperCase(),
    service: pick("service") || old?.service || "",
    notes: [old?.notes, pick("message", "notes", "details")].filter(Boolean).join("\n"),
    source: "Website",
    updatedAt: now,
  });
  await saveCustomer(c);
  later(startLead(c, "your website enquiry form"));
  return done();
}

/* ---------- photo upload page ---------- */
async function convByToken(t: string): Promise<Conv | null> {
  if (!/^[a-f0-9]{32}$/.test(t)) return null;
  const { data } = await db.from("conversations").select("*").eq("photo_token", t).maybeSingle();
  return data as Conv | null;
}
async function photos(req: Request, url: URL) {
  const conv = await convByToken(url.searchParams.get("t") || "");
  if (!conv) return json({ error: "This link has expired. Reply to our text and we'll send a new one." }, 404);
  const s = await settings();
  if (req.method === "GET") return json({ business: s.business, owner: s.owner, name: (conv.details?.name || conv.name || "").split(" ")[0] });

  const fd = await req.formData();
  const files = fd.getAll("photo").filter((f): f is File => f instanceof File).slice(0, 8);
  if (!files.length) return json({ error: "Choose at least one photo." }, 400);
  const paths: string[] = [];
  for (const f of files) {
    if (!/^image\/(jpeg|png|webp|gif)$/.test(f.type) || f.size > 10 * 1024 * 1024) continue;
    const path = `${OWNER()}/${conv.id}/${crypto.randomUUID()}.jpg`;
    const { error } = await db.storage.from("lead-photos").upload(path, f, { contentType: f.type });
    if (!error) paths.push(path); else console.error("photo upload", error);
  }
  if (!paths.length) return json({ error: "Those files couldn't be saved. Try JPG or PNG photos under 10 MB." }, 400);
  const msgId = await addMessage(conv, { direction: "in", sender: "customer", body: `Sent ${paths.length} photo${paths.length > 1 ? "s" : ""}`, media: paths });
  if (conv.mode === "bot" && !s.paused && !conv.opted_out) later(botTurn(conv.id, { afterMessageId: msgId }));
  else { await updateConv(conv.id, { needs_callum: true }); later(notifyOwner(s, `CTM: ${conv.name || "a lead"} sent ${paths.length} photo(s). Open Conversations in the app.`)); }
  return json({ ok: true, count: paths.length });
}

/* ---------- the app ---------- */
async function owner(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const { data } = await db.auth.getUser(token);
  return data.user?.id === OWNER();
}
async function send(req: Request) {
  const { conversationId, text, keepBot } = await req.json().catch(() => ({}));
  const { data } = await db.from("conversations").select("*").eq("id", conversationId).eq("user_id", OWNER()).maybeSingle();
  const conv = data as Conv | null;
  if (!conv) return json({ error: "Conversation not found." }, 404);
  if (!String(text || "").trim()) return json({ error: "Write a message first." }, 400);
  if (conv.opted_out) return json({ error: "They texted STOP, so they can't be sent texts." }, 400);
  try { await sendToCustomer(conv, String(text), "callum"); }
  catch (e) { return json({ error: "Text not sent: " + (e as Error).message }, 502); }
  await updateConv(conv.id, { mode: keepBot ? conv.mode : "callum", needs_callum: false, unread: 0 });
  return json({ ok: true });
}
async function start(req: Request) {
  const { customerId } = await req.json().catch(() => ({}));
  const { data } = await db.from("records").select("data").eq("user_id", OWNER()).eq("col", "customers").eq("id", customerId).maybeSingle();
  if (!data) return json({ error: "Customer not found." }, 404);
  const c: Customer = Object.assign({ id: customerId }, data.data);
  const s = await settings();
  if (s.paused) return json({ error: "The bot is paused. Turn it on in Conversations first." }, 400);
  if (!isUkMobile(e164(c.phone || ""))) return json({ error: "This customer has no UK mobile number to text." }, 400);
  const conv = await findConv(e164(c.phone));
  if (conv) {
    const { count } = await db.from("messages").select("id", { count: "exact", head: true }).eq("conversation_id", conv.id);
    if (count) return json({ error: "There's already a conversation with this number.", conversationId: conv.id }, 409);
  }
  await startLead(c, c.source || "an enquiry");
  return json({ ok: true, conversationId: (await findConv(e164(c.phone)))?.id });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.split("/").filter(Boolean).pop() || "";
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (!OWNER()) return json({ error: "OWNER_USER_ID isn't set." }, 500);

  try {
    if (route === "photos") return await photos(req, url);
    if (req.method !== "POST") return json({ error: "Not found" }, 404);
    if (route === "form") return await form(req);
    if (route === "send" || route === "start") {
      if (!(await owner(req))) return json({ error: "Sign in to the app first." }, 401);
      return route === "send" ? await send(req) : await start(req);
    }
    if (route === "sms" || route === "voice" || route === "voice-done") {
      const params = new URLSearchParams(await req.text());
      if (!(await fromTwilio(req, route, params))) return new Response("Bad signature", { status: 403 });
      if (route === "voice") return await voice(params);
      if (route === "voice-done") return await voiceDone(params);
      later(incomingText(params.get("From") || "", params.get("Body") || ""));
      return twiml();
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    console.error(route, e);
    return route.startsWith("voice") ? twiml(SORRY_LANDLINE) : json({ error: "Something went wrong." }, 500);
  }
});
