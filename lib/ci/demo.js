// DEMO conversations, so the owner can see Customer Intelligence working
// before Meta is connected. Every row is flagged is_demo, names end in
// "(demo)", numbers use the 868-555 range, and "Remove demo data" deletes
// all of it. Nothing here touches real repairs or customers.
import { ingestMessages } from "./store.js";

const H = 3600000;
const D = 24 * H;

export function demoConversations(now = Date.now()) {
  const at = (ago) => new Date(now - ago);
  const conv = [];
  let n = 0;
  const add = (channel, contactExternalId, phone, name, rows) => {
    for (const [ago, direction, body, extra] of rows) {
      conv.push({ channel, contactExternalId, phone, name, externalId: `demo-${contactExternalId}-${++n}`, direction, sentAt: at(ago), kind: "text", body, origin: "demo", isDemo: true, ...(extra || {}) });
    }
  };
  add("whatsapp", "18685550101", "18685550101", "Kerry-Ann (demo)", [
    [9 * D, "in", "Hi, how much to change the screen on an iPhone 13 Pro?"],
    [9 * D - 20 * 60000, "out", "Hi Kerry-Ann! Original screen for the iPhone 13 Pro is $1,450, about 2 hours to fit."],
    [9 * D - 40 * 60000, "in", "Ok let me think about it, I'll come back when I get paid at the end of the month"],
  ]);
  add("whatsapp", "18685550102", "18685550102", "Marcus (demo)", [
    [26 * H, "in", "Good morning, my Samsung A54 not charging at all"],
    [25 * H, "out", "Morning Marcus, bring it in and we'll check the charging port. Usually $350 if it's the port."],
    [5 * H, "in", "Ok I can come today after 4, how long it does take?"],
  ]);
  add("whatsapp", "18685550103", "18685550103", "Dana (demo)", [
    [6 * D, "in", "Do you have a battery for a Pixel 7?"],
    [6 * D - 30 * 60000, "out", "We don't have the Pixel 7 battery in stock right now, need to order it. It should arrive next week. Price would be $600."],
    [6 * D - 35 * 60000, "in", "Ok please let me know when it comes"],
    [6 * D - 40 * 60000, "out", "Will do, we'll message you as soon as it lands."],
  ]);
  add("whatsapp", "18685550104", "18685550104", "Sean (demo)", [
    [4 * D, "out", "Hi Sean, your iPhone 11 should be ready on Friday, we're just waiting on the back glass."],
    [D, "in", "Hi, any update on the phone?"],
  ]);
  add("messenger", "demo-psid-105", "", "Alicia (demo)", [
    [3 * D, "in", "I collected my iPad last week and the screen is not working again, touch stops responding. Very disappointed"],
    [3 * D - H, "out", "Sorry to hear that Alicia, please bring it in. It's under warranty so no charge for the check."],
    [2 * D, "in", "I passed yesterday and nobody was there?? This is the second time"],
  ], );
  add("messenger", "demo-psid-106", "", "Jason (demo)", [
    [40 * 60000 + 3 * H, "in", "Yo how much for PS5 hdmi port repair", { referral: { source: "ads", type: "OPEN_THREAD", id: "demo-ad-1", headline: "Console repairs — same week" } }],
  ]);
  add("whatsapp", "18685550107", "18685550107", "Priya (demo)", [
    [12 * D, "in", "Need a quote to fix water damage on a MacBook Air"],
    [12 * D - 2 * H, "out", "For water damage on the MacBook Air we need to open it first. Diagnostic is $200 and goes toward the repair. We'll check it and get back to you tomorrow."],
    [11 * D, "in", "Ok thanks"],
  ]);
  add("whatsapp", "18685550108", "18685550108", "Ravi (demo)", [
    [20 * D, "in", "Hi, I need a screen protector and case for iPhone 15 Pro Max, do you have?"],
    [20 * D - H, "out", "Yes we have both. Tempered glass $120, clear case $150."],
    [20 * D - 2 * H, "in", "Cool I'll pass by on Saturday"],
  ]);
  return conv;
}

export async function loadDemoData() {
  return ingestMessages(demoConversations());
}
