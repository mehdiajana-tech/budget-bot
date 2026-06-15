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

function monthKey(offsetMonths = 0) {
  const d = new Date();
  d.setMonth(d.getMonth() + offsetMonths);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel() {
  const d = new Date();
  return d.toLocaleString("default", { month: "long", year: "numeric" });
}

async function getOrCreateBudget(mk) {
  const { data } = await supabase.from("budgets").select("*").eq("month_key", mk).single();
  if (data) return data;
  const { data: created, error } = await supabase
    .from("budgets")
    .insert({ month_key: mk, total: 0, categories: [] })
    .select().single();
  if (error) console.error("Budget create error:", error);
  return created;
}

async function getTransactions(mk) {
  const { data } = await supabase.from("transactions").select("*").eq("month_key", mk).order("created_at", { ascending: false });
  return data || [];
}

async function buildContext() {
  const mk = monthKey();
  const budget = await getOrCreateBudget(mk);
  const txns = await getTransactions(mk);
  const totalSpent = txns.filter(t => t.type === "expense").reduce((s, t) => s + Number(t.amount), 0);
  const totalIncome = txns.filter(t => t.type === "income").reduce((s, t) => s + Number(t.amount), 0);
  const byPerson = { Mehdi: 0, Meriem: 0 };
  const byCat = {};
  txns.filter(t => t.type === "expense").forEach(t => {
    byPerson[t.person] = (byPerson[t.person] || 0) + Number(t.amount);
    byCat[t.category] = (byCat[t.category] || 0) + Number(t.amount);
  });
  return { budget, txns, totalSpent, totalIncome, byPerson, byCat, mk };
}

const SYSTEM = `You are a concise family budget assistant for Mehdi and Meriem. Currency is ${CURRENCY}.

When you need to save data, output a ACTIONS block at the very end of your message.
The ACTIONS block contains a JSON array of actions to execute — you can include MULTIPLE actions at once.

Format (must be exact):
[[ACTIONS:[{"type":"...","...":"..."},{"type":"...","...":"..."}]]]

Action types:

1. Log a transaction:
{"type":"log","person":"Mehdi","txnType":"expense","amount":150.00,"category":"Groceries","note":"supermarket"}

2. Set total monthly budget:
{"type":"set_budget","total":25000.00}

3. Set/update ALL categories at once (use this when user provides a full list):
{"type":"set_all_categories","categories":[{"name":"Groceries","limit":3000},{"name":"Nanny","limit":3000},{"name":"Electricity & Water","limit":600}]}

4. Set one category limit:
{"type":"set_category","category":"Groceries","limit":3000.00}

5. Delete a category:
{"type":"delete_category","category":"Category Name"}

RULES:
- When user gives a full budget breakdown, use set_budget + set_all_categories together in one ACTIONS block
- When user logs an expense, use log action
- ALWAYS save data with an ACTIONS block — never just say you will do it
- Keep your reply text SHORT (2-3 lines max, WhatsApp style)
- Respond in the same language the user writes in (English/French/Arabic)
- Person = whoever sent the message unless another name is mentioned
- For reports, use emojis for readability`;

app.post("/webhook", async (req, res) => {
  const twiml = new MessagingResponse();
  const incomingMsg = (req.body.Body || "").trim();
  const from = req.body.From || "";

  console.log(`MSG from ${from}: ${incomingMsg}`);

  try {
    const ctx = await buildContext();
    const person = detectUser(from, incomingMsg);

    const contextBlock = `
---SAVED DATA---
Month: ${monthLabel()}
Sender: ${person}
Monthly budget: ${ctx.budget.total} ${CURRENCY}
Spent: ${ctx.totalSpent.toFixed(2)} ${CURRENCY}
Income: ${ctx.totalIncome.toFixed(2)} ${CURRENCY}
Remaining: ${(ctx.budget.total + ctx.totalIncome - ctx.totalSpent).toFixed(2)} ${CURRENCY}
Mehdi spent: ${(ctx.byPerson.Mehdi || 0).toFixed(2)} ${CURRENCY}
Meriem spent: ${(ctx.byPerson.Meriem || 0).toFixed(2)} ${CURRENCY}
Categories & limits: ${JSON.stringify(ctx.budget.categories)}
Spent by category: ${JSON.stringify(ctx.byCat)}
Last 10 transactions: ${JSON.stringify(ctx.txns.slice(0, 10).map(t => ({ person: t.person, type: t.type, amount: t.amount, category: t.category, note: t.note })))}`;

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
        console.log("Executing actions:", JSON.stringify(actions));

        for (const action of actions) {
          if (action.type === "log") {
            const { error } = await supabase.from("transactions").insert({
              month_key: mk,
              person: action.person || person,
              type: action.txnType || "expense",
              amount: parseFloat(action.amount),
              category: action.category || "Other",
              note: action.note || "",
            });
            if (error) console.error("Log error:", error);
            else console.log("✅ Transaction saved");

          } else if (action.type === "set_budget") {
            const { error } = await supabase.from("budgets")
              .update({ total: parseFloat(action.total) })
              .eq("month_key", mk);
            if (error) console.error("Budget error:", error);
            else console.log("✅ Budget set to", action.total);

          } else if (action.type === "set_all_categories") {
            const { error } = await supabase.from("budgets")
              .update({ categories: action.categories })
              .eq("month_key", mk);
            if (error) console.error("Categories error:", error);
            else console.log("✅ All categories saved:", action.categories.length);

          } else if (action.type === "set_category") {
            let cats = ctx.budget.categories || [];
            const idx = cats.findIndex(c => c.name.toLowerCase() === action.category.toLowerCase());
            if (idx >= 0) cats[idx].limit = parseFloat(action.limit);
            else cats.push({ name: action.category, limit: parseFloat(action.limit) });
            const { error } = await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
            if (error) console.error("Set cat error:", error);
            else console.log("✅ Category updated:", action.category);

          } else if (action.type === "delete_category") {
            const cats = (ctx.budget.categories || []).filter(c => c.name.toLowerCase() !== action.category.toLowerCase());
            const { error } = await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
            if (error) console.error("Del cat error:", error);
            else console.log("✅ Category deleted:", action.category);
          }
        }
      } catch (e) {
        console.error("Action error:", e.message, "Raw:", actionMatch[1]);
      }
    } else {
      console.log("No ACTIONS block found");
    }

    twiml.message(displayText || "Done ✅");
  } catch (e) {
    console.error("Webhook error:", e.message);
    twiml.message("Sorry, something went wrong. Try again.");
  }

  res.type("text/xml");
  res.send(twiml.toString());
});

app.get("/", (req, res) => res.send("Budget bot running ✅"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Budget bot running on port ${PORT}`));
