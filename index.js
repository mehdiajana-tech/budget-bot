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
const USERS = { mehdi: "Mehdi", meriem: "Meriem" };
const DEFAULT_CATEGORIES = ["Groceries","Dining out","Transport","Utilities","Health","Shopping","Entertainment","Education","Other"];

function detectUser(from, body) {
  const lower = body.toLowerCase();
  if (lower.includes("mehdi")) return "Mehdi";
  if (lower.includes("meriem")) return "Meriem";
  return from;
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
  const { data } = await supabase.from("budgets").select("*").eq("month_key", mk).single();
  if (data) return data;
  const cats = DEFAULT_CATEGORIES.map(name => ({ name, limit: 0 }));
  const { data: created } = await supabase.from("budgets").insert({ month_key: mk, total: 0, categories: cats }).select().single();
  return created;
}

async function getTransactions(mk) {
  const { data } = await supabase.from("transactions").select("*").eq("month_key", mk).order("created_at", { ascending: false });
  return data || [];
}

async function buildContext() {
  const budget = await getOrCreateBudget();
  const txns = await getTransactions(monthKey());
  const totalSpent = txns.filter(t => t.type === "expense").reduce((s, t) => s + t.amount, 0);
  const totalIncome = txns.filter(t => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const byPerson = { Mehdi: 0, Meriem: 0 };
  const byCat = {};
  txns.filter(t => t.type === "expense").forEach(t => {
    byPerson[t.person] = (byPerson[t.person] || 0) + t.amount;
    byCat[t.category] = (byCat[t.category] || 0) + t.amount;
  });
  return { budget, txns, totalSpent, totalIncome, byPerson, byCat };
}

const SYSTEM = `You are a friendly family budget assistant for Mehdi and Meriem. Currency is ${CURRENCY}.

You help them:
1. Log expenses or income
2. Check budgets and spending
3. Get reports by category or by person
4. Set monthly budgets and category limits

When someone logs a transaction, extract and respond with a JSON action at the END of your message like:
[[ACTION:{"type":"log","person":"Mehdi","txnType":"expense","amount":150,"category":"Groceries","note":"supermarket"}]]

When someone wants to set the total monthly budget:
[[ACTION:{"type":"set_budget","total":10000}]]

When someone wants to set a category limit:
[[ACTION:{"type":"set_category","category":"Groceries","limit":800}]]

Rules:
- If message is in French or Arabic, respond in that language
- Keep responses short and friendly (WhatsApp style)
- Use ${CURRENCY} for all amounts
- Person is whoever says "I" or "me" or their name (Mehdi/Meriem)
- Categories: Groceries, Dining out, Transport, Utilities, Health, Shopping, Entertainment, Education, Other
- For reports, summarize clearly with emojis for readability
- No JSON block needed for pure questions/reports — just answer from the context provided`;

app.post("/webhook", async (req, res) => {
  const twiml = new MessagingResponse();
  const incomingMsg = req.body.Body || "";
  const from = req.body.From || "";

  try {
    const ctx = await buildContext();
    const person = detectUser(from, incomingMsg);

    const contextMsg = `
Current month: ${monthLabel()}
Total budget: ${ctx.budget.total} ${CURRENCY}
Total spent: ${ctx.totalSpent.toFixed(2)} ${CURRENCY}
Total income added: ${ctx.totalIncome.toFixed(2)} ${CURRENCY}
Remaining: ${(ctx.budget.total + ctx.totalIncome - ctx.totalSpent).toFixed(2)} ${CURRENCY}
Mehdi spent: ${(ctx.byPerson.Mehdi || 0).toFixed(2)} ${CURRENCY}
Meriem spent: ${(ctx.byPerson.Meriem || 0).toFixed(2)} ${CURRENCY}
By category: ${JSON.stringify(ctx.byCat)}
Categories with limits: ${JSON.stringify(ctx.budget.categories)}
Recent transactions (last 10): ${JSON.stringify(ctx.txns.slice(0, 10))}
Message is from: ${person} (phone: ${from})`;

    const aiRes = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 800,
      system: SYSTEM,
      messages: [{ role: "user", content: incomingMsg + "\n\n[CONTEXT]\n" + contextMsg }]
    });

    const fullText = aiRes.content[0].text;
    const actionMatch = fullText.match(/\[\[ACTION:(\{.*?\})\]\]/s);
    let displayText = fullText.replace(/\[\[ACTION:.*?\]\]/s, "").trim();

    if (actionMatch) {
      try {
        const action = JSON.parse(actionMatch[1]);
        const mk = monthKey();

        if (action.type === "log") {
          await supabase.from("transactions").insert({
            month_key: mk,
            person: action.person || person,
            type: action.txnType || "expense",
            amount: parseFloat(action.amount),
            category: action.category || "Other",
            note: action.note || "",
          });
        } else if (action.type === "set_budget") {
          await supabase.from("budgets").update({ total: action.total }).eq("month_key", mk);
        } else if (action.type === "set_category") {
          const cats = ctx.budget.categories.map(c =>
            c.name === action.category ? { ...c, limit: action.limit } : c
          );
          await supabase.from("budgets").update({ categories: cats }).eq("month_key", mk);
        }
      } catch (e) { console.error("Action parse error:", e); }
    }

    twiml.message(displayText);
  } catch (e) {
    console.error(e);
    twiml.message("Sorry, something went wrong. Please try again.");
  }

  res.type("text/xml");
  res.send(twiml.toString());
});

app.get("/", (req, res) => res.send("Budget bot is running!"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Budget bot running on port ${PORT}`));
