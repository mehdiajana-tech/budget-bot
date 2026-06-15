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
const DEFAULT_CATEGORIES = ["Groceries","Dining out","Transport","Utilities","Health","Shopping","Entertainment","Education","Rent","Other"];

function detectUser(from, body) {
  const lower = body.toLowerCase();
  if (lower.includes("meriem")) return "Meriem";
  if (lower.includes("mehdi")) return "Mehdi";
  return "Mehdi";
}

function monthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel() {
  const d = new Date();
  return d.toLocaleString("default", { month: "long", year: "numeric" });
}

async function getOrCreateBudget() {
  const mk = monthKey();
  const { data, error } = await supabase.from("budgets").select("*").eq("month_key", mk).single();
  if (data) return data;
  const cats = DEFAULT_CATEGORIES.map(name => ({ name, limit: 0 }));
  const { data: created, error: err2 } = await supabase
    .from("budgets")
    .insert({ month_key: mk, total: 0, categories: cats })
    .select()
    .single();
  if (err2) console.error("Budget create error:", err2);
  return created;
}

async function getTransactions(mk) {
  const { data, error } = await supabase
    .from("transactions")
    .select("*")
    .eq("month_key", mk)
    .order("created_at", { ascending: false });
  if (error) console.error("Txn fetch error:", error);
  return data || [];
}

async function buildContext() {
  const budget = await getOrCreateBudget();
  const txns = await getTransactions(monthKey());
  const totalSpent = txns.filter(t => t.type === "expense").reduce((s, t) => s + Number(t.amount), 0);
  const totalIncome = txns.filter(t => t.type === "income").reduce((s, t) => s + Number(t.amount), 0);
  const byPerson = { Mehdi: 0, Meriem: 0 };
  const byCat = {};
  txns.filter(t => t.type === "expense").forEach(t => {
    byPerson[t.person] = (byPerson[t.person] || 0) + Number(t.amount);
    byCat[t.category] = (byCat[t.category] || 0) + Number(t.amount);
  });
  return { budget, txns, totalSpent, totalIncome, byPerson, byCat };
}

const SYSTEM = `You are a friendly family budget assistant for Mehdi and Meriem. Currency is ${CURRENCY}.

You help them log expenses, set budgets, and get reports.

VERY IMPORTANT: When you need to save something, you MUST include a JSON action block. The block must be on its own line at the end of your message, formatted EXACTLY like these examples:

To log an expense:
[[ACTION:{"type":"log","person":"Mehdi","txnType":"expense","amount":150.00,"category":"Groceries","note":"supermarket"}]]

To log income:
[[ACTION:{"type":"log","person":"Mehdi","txnType":"income","amount":15000.00,"category":"Income","note":"salary"}]]

To set total monthly budget:
[[ACTION:{"type":"set_budget","total":10000.00}]]

To set a category limit:
[[ACTION:{"type":"set_category","category":"Groceries","limit":800.00}]]

To add a new category:
[[ACTION:{"type":"add_category","category":"New Category Name","limit":500.00}]]

To delete a category:
[[ACTION:{"type":"delete_category","category":"Category Name"}]]

Rules:
- ALWAYS emit an ACTION block when the user logs money, sets a budget, or changes categories
- If user sets multiple category limits in one message, only emit ONE ACTION — pick the first one and confirm you'll do the rest one by one
- If message is in French or Arabic, respond in that language
- Keep responses short and friendly (WhatsApp style, max 3 sentences)
- Use ${CURRENCY} for all amounts
- Available categories: Groceries, Dining out, Transport, Utilities, Health, Shopping, Entertainment, Education, Rent, Other
- Person is whoever sent the message unless they mention someone else's name
- For reports, use emojis to make it readable`;

app.post("/webhook", async (req, res) => {
  const twiml = new MessagingResponse();
  const incomingMsg = (req.body.Body || "").trim();
  const from = req.body.From || "";

  console.log(`Incoming from ${from}: ${incomingMsg}`);

  try {
    const ctx = await buildContext();
    const person = detectUser(from, incomingMsg);

    const contextMsg = `
---CURRENT DATA---
Month: ${monthLabel()}
Sender: ${person}
Total monthly budget: ${ctx.budget.total} ${CURRENCY}
Total spent this month: ${ctx.totalSpent.toFixed(2)} ${CURRENCY}
Total income added: ${ctx.totalIncome.toFixed(2)} ${CURRENCY}
Remaining: ${(ctx.budget.total + ctx.totalIncome - ctx.totalSpent).toFixed(2)} ${CURRENCY}
Mehdi spent: ${(ctx.byPerson.Mehdi || 0).toFixed(2)} ${CURRENCY}
Meriem spent: ${(ctx.byPerson.Meriem || 0).toFixed(2)} ${CURRENCY}
Spending by category: ${JSON.stringify(byCatFormatted(ctx.byCat))}
Budget categories and limits: ${JSON.stringify(ctx.budget.categories)}
Last 10 transactions: ${JSON.stringify(ctx.txns.slice(0, 10).map(t => ({
  person: t.person, type: t.type, amount: t.amount, category: t.category, note: t.note, date: t.created_at
})))}`;

    console.log("Calling Claude...");
    const aiRes = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 800,
      system: SYSTEM,
      messages: [{ role: "user", content: incomingMsg + "\n\n" + contextMsg }]
    });

    const fullText = aiRes.content[0].text;
    console.log("Claude response:", fullText);

    const actionMatch = fullText.match(/\[\[ACTION:(\{[^}]+(?:\}[^}]*)*?\})\]\]/);
    let displayText = fullText.replace(/\[\[ACTION:[\s\S]*?\]\]/g, "").trim();

    if (actionMatch) {
      try {
        const action = JSON.parse(actionMatch[1]);
        const mk = monthKey();
        console.log("Executing action:", action);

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
          else console.log("Transaction saved!");

        } else if (action.type === "set_budget") {
          const { error } = await supabase.from("budgets")
            .update({ total: parseFloat(action.total) })
            .eq("month_key", mk);
          if (error) console.error("Set budget error:", error);
          else console.log("Budget updated!");

        } else if (action.type === "set_category") {
          let cats = ctx.budget.categories || [];
          const exists = cats.find(c => c.name.toLowerCase() === action.category.toLowerCase());
          if (exists) {
            cats = cats.map(c => c.name.toLowerCase() === action.category.toLowerCase() ? { ...c, limit: parseFloat(action.limit) } : c);
          } else {
            cats.push({ name: action.category, limit: parseFloat(action.limit) });
          }
          const { error } = await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
          if (error) console.error("Set category error:", error);
          else console.log("Category updated!");

        } else if (action.type === "add_category") {
          const cats = ctx.budget.categories || [];
          if (!cats.find(c => c.name.toLowerCase() === action.category.toLowerCase())) {
            cats.push({ name: action.category, limit: parseFloat(action.limit) || 0 });
            const { error } = await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
            if (error) console.error("Add category error:", error);
          }

        } else if (action.type === "delete_category") {
          const cats = (ctx.budget.categories || []).filter(c => c.name.toLowerCase() !== action.category.toLowerCase());
          const { error } = await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
          if (error) console.error("Delete category error:", error);
        }

      } catch (e) {
        console.error("Action parse/execute error:", e.message, "Raw match:", actionMatch[1]);
      }
    } else {
      console.log("No action block found in response");
    }

    twiml.message(displayText || "Done!");
  } catch (e) {
    console.error("Webhook error:", e.message, e.stack);
    twiml.message("Sorry, something went wrong. Please try again in a moment.");
  }

  res.type("text/xml");
  res.send(twiml.toString());
});

function byCatFormatted(byCat) {
  return Object.entries(byCat).map(([cat, amt]) => `${cat}: ${amt.toFixed(2)} ${CURRENCY}`);
}

app.get("/", (req, res) => res.send("Budget bot is running! ✅"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Budget bot running on port ${PORT}`));
