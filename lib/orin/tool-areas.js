// Which tools a question is sent with. Sorin has over 100 tools; describing all
// of them on every model call took more room than everything else put together
// and gave the quick models a lot to choose from. So a chat starts with the
// everyday lookups, the areas its words are about, and load_tools, which lets
// the model open any other area itself. Plain code picks the areas: no AI call.
//
// Nothing here decides what's ALLOWED. toolsFor/toolPermitted (tools.js) still
// do that; this only leaves out permitted tools that aren't needed yet, and
// runTool still runs a permitted tool that wasn't loaded.
//
// Prompt caching: tools are only ever added at the end, and a conversation
// keeps the areas it has opened (saved with each answer), so a follow-up starts
// with exactly the same tools as the question before it.

/** Always sent: finding things. */
export const CORE_TOOLS = [
  "search_repairs", "get_repair", "work_in_progress", "list_repairs", "daily_briefing", "customer_history", "price_lookup",
  "inventory_lookup", "upcoming_appointments", "open_reminders", "search_leads", "search_invoices", "get_invoice",
];

/** Every other tool is in at least one area (scripts/test-orin-tool-areas.mjs checks). */
export const TOOL_AREAS = {
  repairs: ["set_repair_status", "set_repair_technician", "set_repair_due_date", "update_repair_details", "draft_repair_price", "draft_repair_payment",
    "draft_checkin", "add_repair_note", "draft_ready_email", "list_technicians", "device_mix", "technician_workload"],
  invoices: ["draft_invoice", "edit_invoice", "send_invoice_email", "draft_invoice_email", "draft_repair_payment", "outstanding_balances"],
  expenses: ["log_expense", "log_expenses", "draft_expense", "find_expenses", "draft_expense_update", "expense_breakdown", "analyze_expense_patterns", "supplier_orders"],
  money: ["business_summary", "outstanding_balances", "cash_position", "repair_profitability", "draft_bank_transaction", "get_cash_flow_forecast",
    "get_safe_to_spend_balance", "get_cash_recovery_plan", "get_custom_order_funding", "evaluate_order_deposit", "expense_breakdown", "data_quality"],
  forecasts: ["sales_forecast", "intelligence_forecast", "get_revenue_forecast", "get_profit_forecast", "get_repair_completion_predictions", "get_weighted_pipeline_profit",
    "simulate_financial_decision", "optimize_capital_allocation", "get_cash_forecast_accuracy", "get_break_even_contribution", "get_sales_target_recovery_plan",
    "get_business_risks", "get_revenue_recovery_opportunities", "get_forecast_accuracy", "get_cash_flow_forecast", "get_inventory_demand_forecast"],
  agenda: ["agenda", "agenda_suggestions", "add_agenda_tasks", "add_agenda_task", "add_agenda_link", "edit_agenda_task", "delete_agenda_task", "reorder_agenda",
    "fill_agenda", "move_unfinished_agenda", "set_agenda_item_done"],
  schedule: ["book_appointment", "update_appointment", "create_reminder", "update_reminder"],
  leads: ["leads_overview", "create_lead", "update_lead", "draft_lead_quote", "add_lead_note"],
  conversations: ["customer_conversation", "customer_followups", "customer_intelligence", "search_conversations"],
  prices: ["price_categories", "update_price", "create_price", "merge_price_categories", "move_price_models", "rename_price_model", "rename_price_option",
    "remove_price", "edit_saved_search", "price_search_demand"],
  stock: ["update_inventory", "create_inventory_item", "find_parts_orders", "set_parts_order_status", "parts_orders_summary", "get_inventory_demand_forecast",
    "get_smart_restock_recommendations", "price_search_demand"],
  suppliers: ["supplier_contacts", "add_supplier_contact", "update_supplier_contact", "remove_supplier_contact", "supplier_orders"],
  history: ["retrieve_repair_knowledge", "retrieve_past_discussions"],
};
export const AREA_NAMES = Object.keys(TOOL_AREAS);

// The words that open an area. Deliberately loose: an extra area costs a little
// room, a missing one costs an extra step.
const AREA_WORDS = {
  repairs: /\b(?:repairs?|repaired|fix(?:ed|es|ing)?|tickets?|jobs?|devices?|check(?:ed|ing)?[ -]?in|status|technicians?|techs?|assign(?:ed)?|reassign|due|overdue|ready|done|pick(?:ed|ing|s)?[ -]?up|colou?rs?|imei|passcode|transferr?ed|collect(?:ed|ion)?|waiting|diagnos\w*|in progress|notes?|jot|write (?:it |that |this )?down|paid|pay(?:s|ing|ments?)?|deposit|down ?payment|warranty|workload|cancel(?:led)?|crack(?:ed)?|broken|finished|mark|work(?:ed|ing)?|busy|busiest|until|by (?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i,
  invoices: /\b(?:invoices?|invoiced|invoicing|inv-?\d*|bill(?:s|ed|ing)?|receipts?|quotation|line items?|resend|deposit|down ?payment|balance|owes?|owed|owing|unpaid|paid|e-?mail(?:ed)?)\b/i,
  expenses: /\b(?:expenses?|spen[dt]|spending|costs?|paid|pay(?:ing)?|bought|purchase[ds]?|receipts?|petty cash|rent|salar(?:y|ies)|wages?|utilities|shipping|customs|supplier orders?|log (?:it|that|this|these|them))\b/i,
  money: /\b(?:money|cash|bank(?:ed)?|deposits?|withdr[ae]w(?:al|n|als)?|transfers?|account(?:s|ing)?|profit\w*|margins?|revenue|sales?|earn(?:ed|ings?)?|income|turnover|made|make this|owes?|owed|owing|outstanding|unpaid|balances?|refunds?|afford|safe to spend|fund(?:s|ing|ed)?|front(?:ed|ing)?|how(?:'s| is| are| was) (?:the )?(?:business|shop|we|things)|performance|numbers|figures|costs?|missing|records|gaps|how long|average|compared?|versus|vs|(?:last|this) (?:week|month|quarter|year)|january|february|march|april|june|july|august|september|october|november|december)\b/i,
  forecasts: /\b(?:forecast\w*|predict\w*|project(?:ed|ion|ions)|expect(?:ed)?|likely|probabil\w*|scenarios?|what if|what happens if|simulat\w*|break[ -]?even|targets?|goals?|on track|risks?|recover\w*|catch up|pipeline|invest\w*|allocat\w*|strateg\w*|best way|should (?:we|i)|next (?:week|month|quarter|year)|end of (?:the )?(?:month|year)|afford|hire|improve|grow(?:th)?|accura\w*|completion|wrong|problems?|look(?:ing)? (?:for|like)|worr(?:y|ied)|attention)\b/i,
  agenda: /\b(?:agenda|tasks?|to-?dos?|my day|plan(?:ned|ning)?|suggest|unfinished|tick(?:ed)?|untick|check off|uncheck|reorder|re-?order|carry over|(?:top|bottom|end) of the list|list for|number \d+|what'?s (?:on|up|happening)|(?:do|doing) today)\b/i,
  schedule: /\b(?:appointments?|appt|book(?:ed|ing|ings)?|schedul\w*|reschedul\w*|remind(?:er|ers|ed)?|come in|coming in|drop(?:ping)? off|follow[ -]?ups?|call (?:him|her|them|back)|calendar|don'?t (?:let me )?forget|remember to|move .{1,40} to|snooze|cancel(?:led|s)?|(?:can'?t|cannot|won'?t) (?:make it|come)|(?:at|for|by) \d{1,2}(?::\d{2})?|\d{1,2}(?::\d{2})? ?[ap]\.?m)\b/i,
  leads: /\b(?:leads?|enquir\w*|inquir\w*|quot(?:e|ed|es|ing)|prospects?|new customers?|interested|follow[ -]?ups?|contacted|convert\w*|conversion)\b/i,
  conversations: /\b(?:messag\w*|whats ?app\w*|messenger|instagram|insta|dms?|chat(?:s|ted)?|conversations?|repl(?:y|ied|ies)|said|says?|told|promis\w*|complain\w*|follow[ -]?ups?|customers? (?:want|ask|need|say|intelligence)\w*|asked|asking|sentiment|unanswered)\b/i,
  prices: /\b(?:pric(?:e|es|ed|ing|elist)|categor\w*|merge|rename|saved search\w*|common search\w*|search(?:ed|es|ing)?|demand|charge|catalog(?:ue)?|(?:add|remove|delete) .{1,60} (?:to|from) (?:the )?(?:prices?|list))\b/i,
  stock: /\b(?:stock\w*|inventor\w*|restock\w*|re-?order\w*|parts?|quantit\w*|in stock|run(?:ning)? (?:out|low)|low on|how many|units?|orders?|ordered|arriv\w*|backorder\w*|shipments?|deliver\w*|demand|used)\b/i,
  suppliers: /\b(?:suppliers?|vendors?|wholesale\w*|distributor\w*|mobilesentrix|supplier contacts?|contact list|who (?:sells|supplies)|orders?)\b/i,
  history: /\b(?:before|previous(?:ly)?|last time|past|similar|same (?:issue|problem|fault)|symptoms?|usual(?:ly)?|stuck|caus\w*|how did we|ever (?:had|seen|fixed)|we (?:discuss|talk|decide|agree|say)\w*|earlier (?:chat|conversation|discussion)|knowledge|remember when|won'?t (?:turn|charge|boot)|no (?:power|display|signal|charge))\b/i,
};
// A device in anything but a plain question could be about a repair, a price or a
// stock item ("the S22 LCD should be 650 now"). In a plain question it's usually a
// lookup, which is always loaded.
const DEVICE_WORDS = /\b(?:phones?|iphones?|ipads?|samsung|galaxy|pixel|macbooks?|laptops?|tablets?|watch|screens?|lcds?|oleds?|batter(?:y|ies)|[asz]\d{2})\b/i;
const CONTACT_WORDS = /\b(?:numbers?|phone|whats ?app|e-?mails?|address|website|name)\b/i;
const PLAIN_QUESTION = /^\s*(?:hi|hey|hello|ok|okay|so|and|sorin|please|also)?[\s,]*(?:what|which|who|whom|whose|when|where|why|how|did|do|does|is|are|was|were|has|have|had|any|can|could|show|list|find|check|look)\b/i;
// Nothing but a lookup or small talk: the tools that are always loaded cover it.
const LOOKUP = /^\s*(?:hi|hey|hello|thanks?|thank you|good (?:morning|afternoon|evening|night)|yes|no|ok|okay)\b[\s!.]*$|\bhow much (?:is|are|for|to)\b|\bwhat(?:'?s| is| are) .{0,60}\b(?:numbers?|phone|e-?mail|address)\b|\b(?:where|who)(?:'?s| is| are)\b|\b(?:is|are|do we have|have we got|got any|any|find|search|look up|show(?: me)?|check)\b.{0,40}\b(?:phones?|iphones?|ipads?|samsung|galaxy|pixel|macbooks?|screens?|batter(?:y|ies)|[asz]\d{2})\b/i;
// The page they're on says what "this" and "clear it" are about (window.RPC_CURRENT_VIEW).
const VIEW_WORDS = [
  [/agenda/i, "agenda"], [/invoice/i, "invoices"], [/lead/i, "leads"], [/inventory|stock|parts/i, "stock"], [/price/i, "prices"],
  [/appoint|booking|reminder/i, "schedule"], [/account|expense|cash|bank/i, "expenses"], [/supplier/i, "suppliers"], [/intel|customer/i, "conversations"],
  [/repair|intake|check-?in|tickets?/i, "repairs"], [/forecast/i, "forecasts"],
];

/** The areas a message is about, in a fixed order. */
export function areasIn(text) {
  const t = String(text || "");
  return AREA_NAMES.filter((area) => AREA_WORDS[area].test(t));
}

function pageAreas(page) {
  const out = [];
  if (page?.agendaDay) out.push("agenda");
  if (page?.customer) out.push("conversations");
  if (page?.repairId || (page?.mentions || []).length) out.push("repairs");
  for (const [pattern, area] of VIEW_WORDS) if (pattern.test(String(page?.view || ""))) out.push(area);
  return out;
}

/**
 * The areas to open for a question: what the conversation already has open
 * (first, in the order it was opened), then what earlier questions, this one
 * and the page are about.
 */
export function chooseAreas({ text, previous = [], page = null, changeIntent = false, quote = "" }) {
  const saved = [...previous].reverse().find((m) => m.role === "assistant" && Array.isArray(m.meta?.toolAreas))?.meta.toolAreas || [];
  const areas = new Set(saved.filter((area) => TOOL_AREAS[area]));
  for (const m of previous) if (m.role === "user") for (const area of areasIn(m.content)) areas.add(area);
  const now = [...areasIn(text), ...areasIn(quote), ...pageAreas(page)];
  if ((changeIntent || !PLAIN_QUESTION.test(text)) && DEVICE_WORDS.test(text)) now.push("repairs", "prices", "stock");
  if (changeIntent && CONTACT_WORDS.test(text)) now.push("repairs", "leads", "suppliers");
  // Nothing recognised, and not a simple lookup: open everything rather than guess wrong.
  if (!now.length && !areas.size && (changeIntent || !LOOKUP.test(text))) return [...AREA_NAMES];
  for (const area of now) areas.add(area);
  return [...areas];
}

export const LOAD_TOOLS = "load_tools";
/** Added to the instructions when a chat starts with only some of its tools. */
export const LOAD_TOOLS_NOTE = `Your tools come in areas, and only the ones this chat needs so far are loaded. The instructions above name tools that may not be in your list yet: when you need one, call ${LOAD_TOOLS} with its area and it's there for your next step. Do that before ever saying something can't be done, isn't available or isn't recorded.`;

/**
 * The tools for one question, out of every tool this caller may use (`all`,
 * from toolsFor). `tools` is what to send now; open(areas) returns the
 * definitions to add, once each.
 */
export function toolLoader(all, areas) {
  const byName = new Map(all.map((tool) => [tool.name, tool]));
  const permitted = AREA_NAMES.filter((area) => TOOL_AREAS[area].some((name) => byName.has(name)));
  const loaded = new Set();
  const opened = [];
  const add = (names) => names.filter((name) => byName.has(name) && !loaded.has(name)).map((name) => { loaded.add(name); return byName.get(name); });
  const open = (list) => (Array.isArray(list) ? list : []).filter((area) => permitted.includes(area) && !opened.includes(area)).flatMap((area) => { opened.push(area); return add(TOOL_AREAS[area]); });
  const tools = add(CORE_TOOLS);
  // The same for this caller whatever is loaded, so it doesn't disturb the prompt cache.
  if (permitted.length) {
    tools.push({
      name: LOAD_TOOLS,
      description: `Loads more of your tools. Open every area you need in one call. Areas and their tools:\n${permitted.map((area) => `${area}: ${TOOL_AREAS[area].filter((name) => byName.has(name)).join(", ")}`).join("\n")}`,
      input_schema: { type: "object", properties: { areas: { type: "array", items: { type: "string", enum: permitted } } }, required: ["areas"], additionalProperties: false },
    });
  }
  tools.push(...open(areas));
  return {
    tools, opened, permitted, open,
    has: (name) => loaded.has(name),
    areaOf: (name) => (byName.has(name) ? permitted.find((area) => TOOL_AREAS[area].includes(name)) : undefined),
  };
}
