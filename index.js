const express = require("express");
const { MessagingResponse } = require("twilio").twiml;
const Anthropic = require("@anthropic-ai/sdk");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
const CURRENCY = "AED";

function detectUser(from, body) {
  const lower = body.toLowerCase();
  if (lower.includes("meriem")) return "Meriem";
  if (lower.includes("mehdi")) return "Mehdi";
  return "Mehdi";
}

function getCurrentCycleInfo() {
  const now = new Date();
  const day = now.getDate();
  const month = now.getMonth();
  const year = now.getFullYear();
  const START_DAY = 25;

  let cycleStart, cycleEnd, monthKey;

  if (day >= START_DAY) {
    cycleStart = new Date(year, month, START_DAY);
    cycleEnd = new Date(year, month + 1, START_DAY - 1);
    monthKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  } else {
    const prevMonth = month === 0 ? 11 : month - 1;
    const prevYear = month === 0 ? year - 1 : year;
    cycleStart = new Date(prevYear, prevMonth, START_DAY);
    cycleEnd = new Date(year, month, START_DAY - 1);
    monthKey = `${prevYear}-${String(prevMonth + 1).padStart(2, "0")}`;
  }

  const totalDays = Math.round((cycleEnd - cycleStart) / (1000 * 60 * 60 * 24)) + 1;
  const daysElapsed = Math.round((now - cycleStart) / (1000 * 60 * 60 * 24)) + 1;
  const daysRemaining = totalDays - daysElapsed;
  const proRataPct = (totalDays / 30);

  return { cycleStart, cycleEnd, monthKey, totalDays, daysElapsed, daysRemaining, proRataPct,
    label: cycleStart.toLocaleDateString("en", { month: "long", day: "numeric" }) + " – " + cycleEnd.toLocaleDateString("en", { month: "long", day: "numeric", year: "numeric" }) };
}

async function getSettings() {
  const { data } = await supabase.from("settings").select("value").eq("key", "budget_config").single();
  return data ? data.value : { budget_start_day: 25, full_monthly_total: 25000, full_categories: [] };
}

async function getOrCreateBudget(mk, settings) {
  const { data } = await supabase.from("budgets").select("*").eq("month_key", mk).single();
  if (data) return data;

  const cycle = getCurrentCycleInfo();
  const ratio = cycle.totalDays / 30;
  const cats = (settings.full_categories || []).map(c => ({
    name: c.name,
    limit: Math.round(c.limit * ratio),
    full_limit: c.limit
  }));
  const total = Math.round((settings.full_monthly_total || 25000) * ratio);

  const { data: created } = await supabase.from("budgets")
    .insert({ month_key: mk, total, categories: cats })
    .select().single();
  return created;
}

async function getTransactions(mk) {
  const { data } = await supabase.from("transactions").select("*").eq("month_key", mk).order("created_at", { ascending: false });
  return data || [];
}

async function buildContext() {
  const cycle = getCurrentCycleInfo();
  const settings = await getSettings();
  const budget = await getOrCreateBudget(cycle.monthKey, settings);
  const txns = await getTransactions(cycle.monthKey);
  const totalSpent = txns.filter(t => t.type === "expense").reduce((s, t) => s + Number(t.amount), 0);
  const totalIncome = txns.filter(t => t.type === "income").reduce((s, t) => s + Number(t.amount), 0);
  const byPerson = { Mehdi: 0, Meriem: 0 };
  const byCat = {};
  txns.filter(t => t.type === "expense").forEach(t => {
    byPerson[t.person] = (byPerson[t.person] || 0) + Number(t.amount);
    byCat[t.category] = (byCat[t.category] || 0) + Number(t.amount);
  });
  return { budget, txns, totalSpent, totalIncome, byPerson, byCat, cycle, settings, mk: cycle.monthKey };
}

const SYSTEM = `You are a concise family budget assistant for Mehdi and Meriem. Currency is ${CURRENCY}.
Budget cycle runs from the 25th of each month to the 24th of the next.

When saving data, output an ACTIONS block at the end of your message:
[[ACTIONS:[{"type":"..."},{"type":"..."}]]]

Action types:
- Log expense: {"type":"log","person":"Mehdi","txnType":"expense","amount":150.00,"category":"Groceries","note":"supermarket"}
- Log income: {"type":"log","person":"Mehdi","txnType":"income","amount":5000.00,"category":"Income","note":"salary"}  
- Set total budget: {"type":"set_budget","total":8332.00}
- Set all categories: {"type":"set_all_categories","categories":[{"name":"Groceries","limit":1000,"full_limit":3000}]}
- Update one category: {"type":"set_category","category":"Groceries","limit":1000}
- Update full month settings: {"type":"update_settings","full_monthly_total":25000,"full_categories":[{"name":"Groceries","limit":3000}]}
- Delete category: {"type":"delete_category","category":"Name"}

RULES:
- Budget cycle context and pro-rata info is provided — use it, don't recalculate
- When reporting budget status, show BOTH the cycle limit AND full monthly limit
- ALWAYS emit ACTIONS when saving anything — never just say you will
- Keep replies SHORT — 3-4 lines max, WhatsApp style
- Respond in the same language the user writes in
- Person = whoever sent the message unless another name is mentioned`;

app.post("/webhook", async (req, res) => {
  const twiml = new MessagingResponse();
  const incomingMsg = (req.body.Body || "").trim();
  const from = req.body.From || "";
  console.log(`MSG: ${incomingMsg}`);

  try {
    const ctx = await buildContext();
    const person = detectUser(from, incomingMsg);

    const contextBlock = `
---CURRENT BUDGET CYCLE---
Cycle: ${ctx.cycle.label}
Days elapsed: ${ctx.cycle.daysElapsed} / ${ctx.cycle.totalDays}
Days remaining: ${ctx.cycle.daysRemaining}
Sender: ${person}

Cycle budget (pro-rata): ${ctx.budget.total} ${CURRENCY}
Full monthly budget: ${ctx.settings.full_monthly_total} ${CURRENCY}
Total spent this cycle: ${ctx.totalSpent.toFixed(2)} ${CURRENCY}
Remaining: ${(ctx.budget.total + ctx.totalIncome - ctx.totalSpent).toFixed(2)} ${CURRENCY}
Mehdi spent: ${(ctx.byPerson.Mehdi || 0).toFixed(2)} ${CURRENCY}
Meriem spent: ${(ctx.byPerson.Meriem || 0).toFixed(2)} ${CURRENCY}

Category limits (cycle / full month):
${(ctx.budget.categories || []).map(c => `  ${c.name}: ${c.limit} / ${c.full_limit || "?"} ${CURRENCY} — spent: ${(ctx.byCat[c.name] || 0).toFixed(2)}`).join("\n")}

Last 10 transactions:
${ctx.txns.slice(0, 10).map(t => `  ${t.person} | ${t.type} | ${t.amount} ${CURRENCY} | ${t.category} | ${t.note}`).join("\n") || "  none yet"}`;

    const aiRes = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      system: SYSTEM,
      messages: [{ role: "user", content: incomingMsg + "\n\n" + contextBlock }]
    });

    const fullText = aiRes.content[0].text;
    console.log("AI:", fullText);

    const actionMatch = fullText.match(/\[\[ACTIONS:(\[[\s\S]*?\])\]\]/);
    let displayText = fullText.replace(/\[\[ACTIONS:[\s\S]*?\]\]/g, "").trim();

    if (actionMatch) {
      try {
        const actions = JSON.parse(actionMatch[1]);
        const mk = ctx.mk;
        for (const action of actions) {
          if (action.type === "log") {
            const { error } = await supabase.from("transactions").insert({
              month_key: mk, person: action.person || person,
              type: action.txnType || "expense", amount: parseFloat(action.amount),
              category: action.category || "Other", note: action.note || ""
            });
            if (error) console.error("Log error:", error);
            else console.log("✅ Transaction saved");

          } else if (action.type === "set_budget") {
            await supabase.from("budgets").update({ total: parseFloat(action.total) }).eq("month_key", mk);
            console.log("✅ Budget updated");

          } else if (action.type === "set_all_categories") {
            await supabase.from("budgets").update({ categories: action.categories }).eq("month_key", mk);
            console.log("✅ All categories saved:", action.categories.length);

          } else if (action.type === "set_category") {
            let cats = ctx.budget.categories || [];
            const idx = cats.findIndex(c => c.name.toLowerCase() === action.category.toLowerCase());
            if (idx >= 0) cats[idx].limit = parseFloat(action.limit);
            else cats.push({ name: action.category, limit: parseFloat(action.limit) });
            await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
            console.log("✅ Category updated");

          } else if (action.type === "update_settings") {
            const newSettings = {
              budget_start_day: 25,
              full_monthly_total: action.full_monthly_total,
              full_categories: action.full_categories
            };
            await supabase.from("settings").upsert({ key: "budget_config", value: newSettings });
            console.log("✅ Settings updated");

          } else if (action.type === "delete_category") {
            const cats = (ctx.budget.categories || []).filter(c => c.name.toLowerCase() !== action.category.toLowerCase());
            await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
            console.log("✅ Category deleted");
          }
        }
      } catch (e) { console.error("Action error:", e.message); }
    }

    twiml.message(displayText || "Done ✅");
  } catch (e) {
    console.error("Error:", e.message);
    twiml.message("Sorry, something went wrong. Try again.");
  }

  res.type("text/xml");
  res.send(twiml.toString());
});

app.get("/", (req, res) => res.send("Budget bot running ✅"));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Budget bot running on port ${PORT}`));
