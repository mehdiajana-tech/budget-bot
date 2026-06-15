const express = require("express");
const twilio = require("twilio");
const { MessagingResponse } = twilio.twiml;
const Anthropic = require("@anthropic-ai/sdk");
const { createClient } = require("@supabase/supabase-js");
const cron = require("node-cron");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

const CURRENCY = "AED";
const TIMEZONE = "Asia/Dubai";
const TWILIO_FROM = process.env.TWILIO_WHATSAPP_FROM || "whatsapp:+14155238886";
const HISTORY_TURNS = 10;

function getNowParts() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIMEZONE, year: "numeric", month: "numeric", day: "numeric"
  }).formatToParts(new Date());
  const get = (t) => parseInt(parts.find(p => p.type === t).value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

function getCycleInfo(startDay) {
  const { year, month, day } = getNowParts();
  let csY, csM;
  if (day >= startDay) { csY = year; csM = month; }
  else if (month === 1) { csM = 12; csY = year - 1; }
  else { csM = month - 1; csY = year; }
  const cycleStart = new Date(Date.UTC(csY, csM - 1, startDay));
  const cycleEnd = new Date(cycleStart);
  cycleEnd.setUTCMonth(cycleEnd.getUTCMonth() + 1);
  cycleEnd.setUTCDate(cycleEnd.getUTCDate() - 1);
  const today = new Date(Date.UTC(year, month - 1, day));
  const msDay = 86400000;
  const totalDays = Math.round((cycleEnd - cycleStart) / msDay) + 1;
  const daysElapsed = Math.round((today - cycleStart) / msDay) + 1;
  const key = `${csY}-${String(csM).padStart(2, "0")}-${String(startDay).padStart(2, "0")}`;
  const fmt = (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return { key, totalDays, daysElapsed, daysRemaining: totalDays - daysElapsed, label: `${fmt(cycleStart)} – ${fmt(cycleEnd)}`, isLastDay: daysElapsed >= totalDays };
}

function detectUser(from, body) {
  const lower = body.toLowerCase();
  if (lower.includes("meriem")) return "Meriem";
  if (lower.includes("mehdi")) return "Mehdi";
  return "Mehdi";
}

const DEFAULT_SETTINGS = { budget_start_day: 25, full_monthly_total: 25000, full_categories: [] };

async function getSettings() {
  const { data } = await supabase.from("settings").select("value").eq("key", "budget_config").single();
  return data ? data.value : DEFAULT_SETTINGS;
}

async function getOrCreateCycleBudget(key, settings) {
  const { data } = await supabase.from("budgets").select("*").eq("month_key", key).single();
  if (data) return data;
  const cats = (settings.full_categories || []).map(c => ({ name: c.name, limit: c.limit, full_limit: c.limit }));
  const { data: created } = await supabase.from("budgets")
    .insert({ month_key: key, total: settings.full_monthly_total || 0, categories: cats })
    .select().single();
  return created || { month_key: key, total: 0, categories: [] };
}

async function getTransactions(key) {
  const { data } = await supabase.from("transactions").select("*").eq("month_key", key).order("created_at", { ascending: false });
  return data || [];
}

async function getHistory(phone) {
  const { data } = await supabase.from("conversations").select("role,content")
    .eq("phone", phone).order("created_at", { ascending: false }).limit(HISTORY_TURNS);
  return (data || []).reverse();
}

async function saveTurn(phone, role, content) {
  await supabase.from("conversations").insert({ phone, role, content });
}

async function recordContact(phone, name) {
  await supabase.from("contacts").upsert({ phone, name, last_seen: new Date().toISOString() }, { onConflict: "phone" });
}

function summarize(budget, txns) {
  const totalSpent = txns.filter(t => t.type === "expense").reduce((s, t) => s + Number(t.amount), 0);
  const totalIncome = txns.filter(t => t.type === "income").reduce((s, t) => s + Number(t.amount), 0);
  const byPerson = { Mehdi: 0, Meriem: 0 };
  const byCat = {};
  txns.filter(t => t.type === "expense").forEach(t => {
    byPerson[t.person] = (byPerson[t.person] || 0) + Number(t.amount);
    byCat[t.category] = (byCat[t.category] || 0) + Number(t.amount);
  });
  return { totalSpent, totalIncome, byPerson, byCat };
}

async function buildContext() {
  const settings = await getSettings();
  const cycle = getCycleInfo(settings.budget_start_day || 25);
  const budget = await getOrCreateCycleBudget(cycle.key, settings);
  const txns = await getTransactions(cycle.key);
  return { settings, cycle, budget, txns, ...summarize(budget, txns), key: cycle.key };
}

function parseActions(text) {
  const marker = "[[ACTIONS:";
  const idx = text.indexOf(marker);
  if (idx === -1) return { display: text.trim(), actions: [] };
  const display = text.slice(0, idx).trim();
  const rest = text.slice(idx + marker.length);
  const lastClose = rest.lastIndexOf("]]");
  const jsonStr = lastClose === -1 ? rest : rest.slice(0, lastClose);
  try { return { display, actions: JSON.parse(jsonStr) }; }
  catch (e) { console.error("Parse error:", e.message); return { display, actions: [] }; }
}

const SYSTEM = `You are a precise, concise family budget assistant for Mehdi and Meriem. Currency is ${CURRENCY}.
The budget runs in CYCLES from the 25th of one month to the 24th of the next. "Month"/"cycle" = this period.
You have the recent conversation, so you can follow up naturally on previous messages.

ALWAYS state the cycle date range when reporting budget status.

CATEGORY RULE — IMPORTANT:
When someone logs an expense, look at the list of existing categories provided.
- If the expense clearly matches ONE existing category, log it directly.
- If it is ambiguous or could fit multiple, or does not clearly match any, DO NOT log yet. Instead ASK the user which category, listing the relevant existing categories as numbered options. Wait for their reply, then log it on the next message.

To save data, append ONE block at the very end of your reply, exactly:
[[ACTIONS:[ ... ]]]
JSON array; multiple actions allowed.

Action types:
- {"type":"log","person":"Mehdi","txnType":"expense","amount":150,"category":"Groceries","note":"shop"}
- {"type":"log","person":"Meriem","txnType":"income","amount":5000,"category":"Income","note":"salary"}
- {"type":"set_budget","total":8332}
- {"type":"set_all_categories","categories":[{"name":"Groceries","limit":1000,"full_limit":3000}]}
- {"type":"set_category","category":"Groceries","limit":1200}
- {"type":"delete_category","category":"Name"}
- {"type":"update_settings","full_monthly_total":25000,"full_categories":[{"name":"Groceries","limit":3000}]}

RULES:
- Current cycle data below is the source of truth. Never invent or recalculate it.
- update_settings = permanent monthly template for FUTURE cycles. set_budget/set_category = current cycle only.
- Only emit a log action once the category is known. If you are asking which category, emit NO action.
- Reply in the user's language (English/French/Arabic). Short, WhatsApp style.
- The sender is given below; attribute "I"/"me" to them unless another name is mentioned.`;

function bar(pct) {
  const filled = Math.round(Math.min(pct, 100) / 10);
  return "█".repeat(filled) + "░".repeat(10 - filled);
}
function money(n) { return Math.round(n).toLocaleString("en-US"); }

function buildDashboard(cycle, budget, s) {
  const L = [];
  L.push(`📊 *Budget report — cycle end*`);
  L.push(`_${cycle.label}_`);
  L.push("");
  const remaining = budget.total - s.totalSpent;
  const overall = budget.total ? (s.totalSpent / budget.total * 100) : 0;
  L.push(`💰 *Total:* ${money(s.totalSpent)} / ${money(budget.total)} ${CURRENCY}`);
  L.push(`${bar(overall)} ${Math.round(overall)}%`);
  L.push(remaining >= 0 ? `✅ ${money(remaining)} ${CURRENCY} under budget` : `⚠️ ${money(-remaining)} ${CURRENCY} over budget`);
  if (s.totalIncome > 0) L.push(`➕ Income added: ${money(s.totalIncome)} ${CURRENCY}`);
  L.push("");
  L.push(`👥 *By person*`);
  L.push(`Mehdi: ${money(s.byPerson.Mehdi || 0)} ${CURRENCY}`);
  L.push(`Meriem: ${money(s.byPerson.Meriem || 0)} ${CURRENCY}`);
  L.push("");
  L.push(`📂 *By category*`);
  const cats = (budget.categories || []).map(c => ({ name: c.name, limit: c.limit, spent: s.byCat[c.name] || 0 }))
    .sort((a, b) => b.spent - a.spent);
  for (const c of cats) {
    if (c.spent === 0 && c.limit === 0) continue;
    const pct = c.limit ? (c.spent / c.limit * 100) : 0;
    L.push(`${c.name}: ${money(c.spent)}/${money(c.limit)}${pct > 100 ? " ⚠️" : ""}`);
    L.push(`${bar(pct)} ${Math.round(pct)}%`);
  }
  L.push("");
  L.push(`New cycle starts tomorrow with a fresh budget 🚀`);
  return L.join("\n");
}

app.post("/webhook", async (req, res) => {
  const twiml = new MessagingResponse();
  const incomingMsg = (req.body.Body || "").trim();
  const from = req.body.From || "";
  console.log(`MSG from ${from}: ${incomingMsg}`);

  try {
    const ctx = await buildContext();
    const person = detectUser(from, incomingMsg);
    await recordContact(from, person);
    const remaining = (ctx.budget.total + ctx.totalIncome - ctx.totalSpent).toFixed(2);
    const history = await getHistory(from);

    const contextBlock = `
---CURRENT CYCLE DATA (source of truth)---
Cycle: ${ctx.cycle.label}
Progress: day ${ctx.cycle.daysElapsed} of ${ctx.cycle.totalDays} (${ctx.cycle.daysRemaining} days remaining)
Sender of this message: ${person}

Cycle total budget: ${ctx.budget.total} ${CURRENCY}
Full normal monthly budget: ${ctx.settings.full_monthly_total} ${CURRENCY}
Spent so far: ${ctx.totalSpent.toFixed(2)} ${CURRENCY}
Income added: ${ctx.totalIncome.toFixed(2)} ${CURRENCY}
Remaining: ${remaining} ${CURRENCY}
Mehdi spent: ${(ctx.byPerson.Mehdi || 0).toFixed(2)} | Meriem spent: ${(ctx.byPerson.Meriem || 0).toFixed(2)}

Existing categories (name | cycle limit | monthly limit | spent):
${(ctx.budget.categories || []).map(c => `  ${c.name} | ${c.limit} | ${c.full_limit ?? c.limit} | ${(ctx.byCat[c.name] || 0).toFixed(2)}`).join("\n") || "  (none set)"}

Recent transactions:
${ctx.txns.slice(0, 12).map(t => `  ${t.person} | ${t.type} | ${t.amount} ${CURRENCY} | ${t.category} | ${t.note || ""}`).join("\n") || "  (none yet)"}`;

    const messages = [...history.map(h => ({ role: h.role, content: h.content })),
      { role: "user", content: incomingMsg + "\n\n" + contextBlock }];

    const aiRes = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 1200, system: SYSTEM, messages
    });

    const fullText = aiRes.content[0].text;
    console.log("AI:", fullText);
    const { display, actions } = parseActions(fullText);
    const key = ctx.key;

    for (const action of actions) {
      try {
        if (action.type === "log") {
          await supabase.from("transactions").insert({
            month_key: key, person: action.person || person,
            type: action.txnType || "expense", amount: parseFloat(action.amount),
            category: action.category || "Other", note: action.note || ""
          });
          console.log("✅ logged", action.amount, action.category);
        } else if (action.type === "set_budget") {
          await supabase.from("budgets").update({ total: parseFloat(action.total) }).eq("month_key", key);
        } else if (action.type === "set_all_categories") {
          await supabase.from("budgets").update({ categories: action.categories }).eq("month_key", key);
        } else if (action.type === "set_category") {
          const cats = ctx.budget.categories || [];
          const i = cats.findIndex(c => c.name.toLowerCase() === action.category.toLowerCase());
          if (i >= 0) cats[i].limit = parseFloat(action.limit);
          else cats.push({ name: action.category, limit: parseFloat(action.limit), full_limit: parseFloat(action.limit) });
          await supabase.from("budgets").update({ categories: cats }).eq("month_key", key);
        } else if (action.type === "delete_category") {
          const cats = (ctx.budget.categories || []).filter(c => c.name.toLowerCase() !== action.category.toLowerCase());
          await supabase.from("budgets").update({ categories: cats }).eq("month_key", key);
        } else if (action.type === "update_settings") {
          const ns = {
            budget_start_day: ctx.settings.budget_start_day || 25,
            full_monthly_total: action.full_monthly_total ?? ctx.settings.full_monthly_total,
            full_categories: action.full_categories ?? ctx.settings.full_categories
          };
          await supabase.from("settings").upsert({ key: "budget_config", value: ns }, { onConflict: "key" });
        }
      } catch (e) { console.error("Action exec error:", e.message); }
    }

    await saveTurn(from, "user", incomingMsg);
    await saveTurn(from, "assistant", display || "Done ✅");

    twiml.message(display || "Done ✅");
  } catch (e) {
    console.error("Webhook error:", e.message);
    twiml.message("Sorry, something went wrong on my end. Please try again.");
  }
  res.type("text/xml");
  res.send(twiml.toString());
});

async function sendCycleEndDashboard() {
  try {
    const settings = await getSettings();
    const cycle = getCycleInfo(settings.budget_start_day || 25);
    const budget = await getOrCreateCycleBudget(cycle.key, settings);
    const txns = await getTransactions(cycle.key);
    const s = summarize(budget, txns);
    const text = buildDashboard(cycle, budget, s);
    const { data: contacts } = await supabase.from("contacts").select("phone");
    for (const c of (contacts || [])) {
      try {
        await twilioClient.messages.create({ from: TWILIO_FROM, to: c.phone, body: text });
        console.log("📤 dashboard sent to", c.phone);
      } catch (e) { console.error("Send failed to", c.phone, e.message); }
    }
  } catch (e) { console.error("Dashboard error:", e.message); }
}

cron.schedule("0 20 * * *", async () => {
  const settings = await getSettings();
  const cycle = getCycleInfo(settings.budget_start_day || 25);
  if (cycle.isLastDay) {
    console.log("Cycle end detected — sending dashboard");
    await sendCycleEndDashboard();
  }
}, { timezone: TIMEZONE });

app.get("/", (req, res) => res.send("Budget bot v2 running ✅"));
app.get("/test-dashboard", async (req, res) => { await sendCycleEndDashboard(); res.send("Dashboard sent (check WhatsApp)"); });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Budget bot v2 running on port ${PORT}`));
