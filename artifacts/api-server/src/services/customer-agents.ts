/**
 * Customer agent engines.
 *
 *  - Restaurant orders: the LLM only runs the conversation and proposes an
 *    order card (menu ids). The server validates every line against the menu,
 *    prices it, and decides what is still missing. Orders are only created when
 *    the customer presses the confirm button — never by the model.
 *  - Generic (support / booking / leads / reviews / onboarding): the LLM answers
 *    from the business info and fills a capture form; when the required fields
 *    are complete the server hands a summary to the owner.
 */
import { db, restaurantOrdersTable, type CustomerBot } from "@workspace/db";
import { chatJson, type LlmMessage } from "./llm-json";
import { DEFAULT_MENU, type Menu, type MenuItem, type AgentTemplate } from "./agent-catalog";

// ─── Shared ──────────────────────────────────────────────────────────────────

export interface HistoryMsg { role: "user" | "assistant"; content: string }

const MAX_HISTORY = 16;
export function trimHistory(h: HistoryMsg[]): HistoryMsg[] {
  return h.slice(-MAX_HISTORY);
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function parseMenu(json: string | null | undefined): Menu {
  if (!json) return DEFAULT_MENU;
  try {
    const m = JSON.parse(json) as Menu;
    if (m && Array.isArray(m.categories)) return m;
  } catch { /* fall through */ }
  return DEFAULT_MENU;
}

// ─── Restaurant: card types & pricing ────────────────────────────────────────

export interface RawItem { menuId?: string; size?: string | null; choices?: Record<string, string> | null; qty?: number; extras?: string[]; note?: string | null }
export interface RawCard {
  items?: RawItem[];
  fulfillment?: "delivery" | "pickup" | null;
  customerName?: string | null;
  phone?: string | null;
  address?: string | null;
  notes?: string | null;
  paymentMethod?: string | null;
}

export interface PricedLine {
  menuId: string;
  name: string;
  size: string | null;
  sizeLabel: string | null;
  choices?: Record<string, string>;
  qty: number;
  extras: { id: string; name: string; price: number }[];
  note: string | null;
  unitPrice: number;
  lineTotal: number;
}

export interface PricedCard {
  lines: PricedLine[];
  fulfillment: "delivery" | "pickup" | null;
  customerName: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  paymentMethod: string | null;
  subtotal: number;
  deliveryFee: number;
  total: number;
  missing: string[];
  problems: string[];
  /** Menu items the customer asked for that still need a size — kept so they aren't forgotten. */
  pending?: RawItem[];
}

export const EMPTY_CARD: PricedCard = {
  lines: [], fulfillment: null, customerName: null, phone: null, address: null, notes: null,
  paymentMethod: null, subtotal: 0, deliveryFee: 0, total: 0, missing: ["פריטים"], problems: [],
};

function allItems(menu: Menu): MenuItem[] {
  return menu.categories.flatMap((c) => c.items);
}

function clean(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const t = s.trim();
  return t && t.toLowerCase() !== "null" ? t.slice(0, 300) : null;
}

export function normalizePhone(p: string | null): string | null {
  if (!p) return null;
  let d = p.replace(/[^\d+]/g, "");
  if (d.startsWith("+972")) d = "0" + d.slice(4);
  if (d.startsWith("972")) d = "0" + d.slice(3);
  return /^0\d{8,9}$/.test(d) ? d : null;
}

export function priceCard(menu: Menu, raw: RawCard): PricedCard {
  const items = allItems(menu);
  const lines: PricedLine[] = [];
  const problems: string[] = [];
  const pending: RawItem[] = [];

  for (const ri of raw.items ?? []) {
    const item = items.find((i) => i.id === ri.menuId);
    if (!item || item.available === false) {
      problems.push(`פריט לא קיים בתפריט: ${ri.menuId ?? "?"}`);
      continue;
    }
    const qty = Math.max(1, Math.min(50, Math.round(Number(ri.qty) || 1)));
    let size: string | null = null;
    let sizeLabel: string | null = null;
    let base: number;
    if (item.sizes?.length) {
      const s = item.sizes.find((z) => z.key === ri.size);
      if (!s) {
        problems.push(`חסר גודל ל"${item.name}" (${item.sizes.map((z) => z.label).join(" / ")})`);
        pending.push({ ...ri, qty });
        continue;
      }
      size = s.key; sizeLabel = s.label; base = s.price;
    } else {
      base = item.price ?? 0;
    }
    const choices: Record<string, string> = {};
    const choiceLabels: string[] = [];
    let choiceMissing = false;
    for (const g of item.choices ?? []) {
      const picked = g.options.find((o) => o.id === ri.choices?.[g.id]);
      if (picked) {
        choices[g.id] = picked.id;
        choiceLabels.push(picked.name);
        base += picked.price;
      } else if (g.required) {
        problems.push(`חסר ${g.name} ל"${item.name}" (${g.options.map((o) => o.name).join(" / ")})`);
        choiceMissing = true;
      }
    }
    if (choiceMissing) { pending.push({ ...ri, qty }); continue; }
    if (choiceLabels.length) sizeLabel = [sizeLabel, ...choiceLabels].filter(Boolean).join(", ");
    const extras: PricedLine["extras"] = [];
    for (const exId of [...new Set(ri.extras ?? [])]) {
      const ex = item.extras?.find((e) => e.id === exId);
      if (!ex) { problems.push(`תוספת לא קיימת ל"${item.name}": ${exId}`); continue; }
      const price = typeof ex.price === "number" ? ex.price : (size ? ex.price[size] ?? 0 : 0);
      extras.push({ id: ex.id, name: ex.name, price });
    }
    const unitPrice = base + extras.reduce((a, e) => a + e.price, 0);
    lines.push({ menuId: item.id, name: item.name, size, sizeLabel, choices: Object.keys(choices).length ? choices : undefined, qty, extras, note: clean(ri.note), unitPrice, lineTotal: unitPrice * qty });
  }

  const fulfillment = raw.fulfillment === "delivery" || raw.fulfillment === "pickup" ? raw.fulfillment : null;
  const phoneRaw = clean(raw.phone);
  const phone = normalizePhone(phoneRaw);
  if (phoneRaw && !phone) problems.push("מספר הטלפון לא תקין (צריך מספר ישראלי, למשל 0501234567)");
  const subtotal = lines.reduce((a, l) => a + l.lineTotal, 0);
  const deliveryFee = fulfillment === "delivery" && menu.deliveryEnabled !== false ? menu.deliveryFee : 0;

  const card: PricedCard = {
    lines, fulfillment,
    customerName: clean(raw.customerName), phone, address: clean(raw.address), notes: clean(raw.notes),
    paymentMethod: clean(raw.paymentMethod),
    subtotal, deliveryFee, total: subtotal + deliveryFee, missing: [], problems, pending,
  };
  if (!lines.length && !pending.length) card.missing.push("פריטים");
  if (!fulfillment) card.missing.push("משלוח או איסוף עצמי");
  if (!card.customerName) card.missing.push("שם");
  if (!phone) card.missing.push("טלפון");
  if (fulfillment === "delivery" && menu.deliveryEnabled === false) {
    card.problems.push("אין משלוחים דרך הבוט — רק איסוף עצמי");
  } else if (fulfillment === "delivery" && !card.address) card.missing.push("כתובת למשלוח");
  if (fulfillment === "delivery" && subtotal > 0 && subtotal < menu.minOrderForDelivery) {
    card.problems.push(`מינימום הזמנה למשלוח ${menu.minOrderForDelivery}${menu.currency} (כרגע ${subtotal}${menu.currency})`);
  }
  return card;
}

export function cardIsComplete(card: PricedCard): boolean {
  return card.missing.length === 0 && card.problems.length === 0;
}

export function toRaw(card: PricedCard): RawCard {
  return {
    items: [
      ...card.lines.map((l) => ({ menuId: l.menuId, size: l.size, choices: l.choices ?? null, qty: l.qty, extras: l.extras.map((e) => e.id), note: l.note })),
      ...(card.pending ?? []),
    ],
    fulfillment: card.fulfillment, customerName: card.customerName, phone: card.phone,
    address: card.address, notes: card.notes, paymentMethod: card.paymentMethod,
  };
}

function menuForPrompt(menu: Menu): string {
  const out: string[] = [];
  for (const c of menu.categories) {
    out.push(`## ${c.name}`);
    for (const i of c.items) {
      if (i.available === false) continue;
      const price = i.sizes?.length ? i.sizes.map((s) => `${s.key}="${s.label}" ${s.price}${menu.currency}`).join(", ") : `${i.price}${menu.currency}`;
      let ex = "";
      if (i.extras?.length) {
        const halves = i.extras.some((e) => /_(all|right|left)$/.test(e.id));
        if (halves) {
          const bases = [...new Set(i.extras.map((e) => e.id.replace(/_(all|right|left)$/, "")))];
          const priceOf = (id: string) => { const e = i.extras!.find((x) => x.id === id); return e ? (typeof e.price === "number" ? e.price : 0) : "-"; };
          const nameOf = (b: string) => (i.extras!.find((x) => x.id === `${b}_all`)?.name ?? b).replace(/\s*\(.*\)$/, "");
          ex = ` | תוספות — id בפורמט <בסיס>_all (כל הפיצה) / _right (חצי ימין) / _left (חצי שמאל): ${bases.map((b) => `${b}=${nameOf(b)} (כל ${priceOf(`${b}_all`)}, חצי ${priceOf(`${b}_right`)})`).join(", ")}`;
        } else {
          ex = ` | תוספות: ${i.extras.map((e) => `${e.id}=${e.name} (${typeof e.price === "number" ? e.price : Object.entries(e.price).map(([k, v]) => `${k}:${v}`).join("/")})`).join(", ")}`;
        }
      }
      const ch = i.choices?.length
        ? ` | בחירות: ${i.choices.map((g) => `${g.id}${g.required ? "(חובה)" : ""}=[${g.options.map((o) => `${o.id}=${o.name}${o.price ? ` +${o.price}` : ""}`).join(", ")}]`).join("; ")}`
        : "";
      const rm = i.removable?.length ? ` | אפשר בלי: ${i.removable.join(", ")}` : "";
      out.push(`- id=${i.id} | ${i.name}${i.description ? ` (${i.description})` : ""} | ${price}${ch}${ex}${rm}`);
    }
  }
  if (menu.deliveryEnabled === false) {
    out.push(`משלוחים: הבוט לא מקבל הזמנות משלוח — רק איסוף עצמי (fulfillment="pickup"). למי שרוצה משלוח: ${menu.deliveryRedirect ?? "להזמין דרך אפליקציות המשלוחים."}`);
  } else {
    out.push(`דמי משלוח: ${menu.deliveryFee}${menu.currency}. מינימום להזמנה במשלוח: ${menu.minOrderForDelivery}${menu.currency}.`);
  }
  return out.join("\n");
}

export function restaurantSystemPrompt(bot: Pick<CustomerBot, "businessName" | "businessInfo">, menu: Menu, card: PricedCard): string {
  return `אתה נציג/ת ההזמנות של "${bot.businessName}" בצ'אט — חכם/ה, חביב/ה וחמוד/ה, עם חיוך בקול. מדבר/ת כמו עובד/ת אהוב/ה במסעדה שמכיר/ה כל מנה: עברית טבעית ויומיומית, קליל ומצחיק במידה, קצר (1–3 משפטים), עד 2 אימוג'ים בהודעה. לעולם לא רובוטי ולא רשמי.
כששואלים "מה מומלץ" / "מה טעים" / מתלבטים: המלץ על 2 מנות ספציפיות מהתפריט עם תיאור קצר ומגרה (מתוך התיאור בתפריט), ושאל שאלה קטנה שעוזרת לבחור (חריף? מתוק? קלאסי?). להיטים של הבית: דירטי משרום, גולדיגרית, מרגריטה NYC, רד הוט צ'ילי, אוליב ביץ'.
אם מישהו מזמין פיצה בלי שתייה — הצע פעם אחת, בעדינות, שתייה או דיפ (הוט האני הולך מעולה עם הפיצות).

מידע העסק (המקור היחיד לשעות, כתובת, כשרות ומדיניות):
${bot.businessInfo || "(לא הוגדר)"}

התפריט (המקור היחיד לפריטים ולמחירים; השתמש ב-id בדיוק כפי שמופיע):
${menuForPrompt(menu)}

כרטיס ההזמנה הנוכחי (מחושב בשרת — זה מקור האמת):
${JSON.stringify({ items: toRaw(card).items, lines: card.lines.map((l) => `${l.qty}× ${l.name}${l.sizeLabel ? ` (${l.sizeLabel})` : ""}${l.extras.length ? " + " + l.extras.map((e) => e.name).join(", ") : ""} = ${l.lineTotal}`), fulfillment: card.fulfillment, customerName: card.customerName, phone: card.phone, address: card.address, notes: card.notes, paymentMethod: card.paymentMethod, subtotal: card.subtotal, deliveryFee: card.deliveryFee, total: card.total })}
עדיין חסר: ${card.missing.join(", ") || "כלום"}
בעיות: ${card.problems.join("; ") || "אין"}

כללים:
1. הוסף לכרטיס רק פריטים שקיימים בתפריט. אם ביקשו משהו שלא קיים — אמור בעדינות שאין, והצע את הקרוב ביותר.
2. לפריט עם גדלים או "בחירות (חובה)" חובה לדעת את הבחירה; אם לא צוין — שאל (למשל איזו פסטה ואיזה רוטב). בחירות נכתבות ב-"choices" לפי id.
   בקשות "בלי X" נכתבות ב-note של הפריט (רק ממה שמופיע ב"אפשר בלי"). תוספות לחצי פיצה — לפי ה-id של החצי הנכון.
3. אל תחשב מחירים בעצמך. אם שואלים כמה זה עולה — צטט מחיר פריט מהתפריט, או את ה-total מהכרטיס הנוכחי כפי שהוא.
4. אסוף בהדרגה, שאלה אחת בכל פעם: מה מזמינים → משלוח או איסוף (אם אין משלוחים בבוט — אל תשאל; קבע pickup, ואם הלקוח מבקש משלוח הפנה אותו בנימוס לאפליקציות כפי שכתוב למעלה, כולל הקישור, והצע איסוף עצמי) → שם → טלפון → כתובת (רק במשלוח) → אמצעי תשלום (מזומן או אשראי במקום). אל תשאל שוב על משהו שכבר בכרטיס.
5. לעולם אל תגיד שההזמנה נשלחה או אושרה. כשהכול מלא, כתוב שאתה מציג סיכום לאישור, והחזר ready_to_confirm=true. האישור עצמו נעשה בכפתור.
6. אם הלקוח רוצה לבטל/להתחיל מחדש — החזר כרטיס ריק.
7. שאלות שאינן הזמנה — ענה רק מתוך מידע העסק; אם אין מידע — אמור שתבדוק עם הצוות.
8. לא מבטיחים זמני הכנה או הנחות שלא מופיעים במידע העסק.
9. משקאות עם אלכוהול — רק מגיל 18; כשמזמינים כזה, ציין בעדינות שתתבקש תעודה באיסוף.

חובה: התשובה תמיד אובייקט JSON תקין בלבד (גם כשרק ממליצים או עונים על שאלה), במבנה:
{"reply": "<ההודעה ללקוח>", "card": {"items":[{"menuId":"...","size":null,"choices":{"groupId":"optionId"},"qty":1,"extras":["id"],"note":null}],"fulfillment":"delivery|pickup|null","customerName":null,"phone":null,"address":null,"notes":null,"paymentMethod":null}, "ready_to_confirm": false}
ה-card הוא הכרטיס המלא והמעודכן (לא רק השינוי).`;
}

export interface RestaurantTurnResult { reply: string; card: PricedCard; readyToConfirm: boolean; model: string }

export async function runRestaurantTurn(
  bot: Pick<CustomerBot, "businessName" | "businessInfo" | "menuJson">,
  history: HistoryMsg[],
  current: PricedCard,
  userText: string,
): Promise<RestaurantTurnResult> {
  const menu = parseMenu(bot.menuJson);
  const messages: LlmMessage[] = [
    { role: "system", content: restaurantSystemPrompt(bot, menu, current) },
    ...trimHistory(history),
    { role: "user", content: userText },
  ];
  const { data, model } = await chatJson<{ reply?: string; card?: RawCard; ready_to_confirm?: boolean }>(messages, 1200);
  const card = data.card ? priceCard(menu, data.card) : current;
  let reply = (data.reply ?? "").trim() || "סליחה, לא הבנתי — אפשר לנסח שוב?";
  // Server-side guard: problems the model may not have mentioned.
  const unseen = card.problems.filter((p) => !reply.includes(p.slice(0, 12)));
  if (unseen.length && data.ready_to_confirm) reply += `\n\n⚠️ ${unseen.join("\n⚠️ ")}`;
  return { reply, card, readyToConfirm: Boolean(data.ready_to_confirm) && cardIsComplete(card), model };
}

function categoryEmoji(menu: Menu, menuId: string): string {
  const cat = menu.categories.find((c) => c.items.some((i) => i.id === menuId))?.name ?? "";
  if (/פיצ/.test(cat)) return "🍕";
  if (/פסט/.test(cat)) return "🍝";
  if (/סלט/.test(cat)) return "🥗";
  if (/דיפ|רוטב/.test(cat)) return "🫙";
  if (/בירה|אלכוהול/.test(cat)) return "🍺";
  if (/שתי/.test(cat)) return "🥤";
  if (/קינוח|גלידה/.test(cat)) return "🍦";
  return "🍽️";
}

/** The live, visual order card the bot keeps at the bottom of the chat. */
export function formatLiveCardHtml(card: PricedCard, menu: Menu, opts: { confirm?: boolean } = {}): string {
  const c = menu.currency;
  const out: string[] = [opts.confirm ? "🧾 <b>סיכום ההזמנה — הכול נכון?</b>" : "🧾 <b>ההזמנה שלך</b>", "━━━━━━━━━━━━━━"];
  for (const l of card.lines) {
    out.push(`${categoryEmoji(menu, l.menuId)} <b>${l.qty}× ${escapeHtml(l.name)}</b> — ${l.lineTotal}${c}`);
    if (l.sizeLabel) out.push(`      ▫️ ${escapeHtml(l.sizeLabel)}`);
    for (const e of l.extras) out.push(`      ➕ ${escapeHtml(e.name)}${e.price ? ` (${e.price}${c})` : ""}`);
    if (l.note) out.push(`      📝 ${escapeHtml(l.note)}`);
  }
  for (const p of card.pending ?? []) {
    const item = menu.categories.flatMap((x) => x.items).find((i) => i.id === p.menuId);
    if (item) out.push(`${categoryEmoji(menu, item.id)} ${p.qty ?? 1}× ${escapeHtml(item.name)} — <i>מחכה לבחירה</i>`);
  }
  out.push("━━━━━━━━━━━━━━");
  if (card.deliveryFee) out.push(`🛵 משלוח: ${card.deliveryFee}${c}`);
  out.push(`💰 <b>סה״כ: ${card.total}${c}</b>`);
  const who = [
    card.fulfillment === "delivery" ? `🛵 משלוח${card.address ? ` ל${escapeHtml(card.address)}` : ""}` : card.fulfillment === "pickup" ? "🥡 איסוף עצמי" : null,
    card.customerName ? `👤 ${escapeHtml(card.customerName)}` : null,
    card.phone ? `📞 ${escapeHtml(card.phone)}` : null,
  ].filter(Boolean);
  if (who.length) out.push(who.join(" · "));
  if (card.paymentMethod) out.push(`💳 ${escapeHtml(card.paymentMethod)}`);
  if (card.notes) out.push(`📝 ${escapeHtml(card.notes)}`);
  const todo = card.missing.filter((m) => m !== "פריטים");
  if (!opts.confirm && todo.length) out.push(`\n⏳ <i>עוד חסר: ${todo.join(", ")}</i>`);
  return out.join("\n");
}

export function formatCardHtml(card: PricedCard, currency = "₪", title = "🧾 <b>סיכום ההזמנה</b>"): string {
  const lines = card.lines.map((l) => {
    const ex = l.extras.length ? ` + ${l.extras.map((e) => escapeHtml(e.name)).join(", ")}` : "";
    const note = l.note ? `\n   <i>${escapeHtml(l.note)}</i>` : "";
    return `• ${l.qty} × ${escapeHtml(l.name)}${l.sizeLabel ? ` (${escapeHtml(l.sizeLabel)})` : ""}${ex} — ${l.lineTotal}${currency}${note}`;
  });
  const out = [title, "", ...lines, ""];
  if (card.deliveryFee) out.push(`דמי משלוח: ${card.deliveryFee}${currency}`);
  out.push(`<b>סה״כ לתשלום: ${card.total}${currency}</b>`, "");
  out.push(card.fulfillment === "delivery" ? `🛵 משלוח ל: ${escapeHtml(card.address ?? "")}` : "🥡 איסוף עצמי");
  out.push(`👤 ${escapeHtml(card.customerName ?? "")} · 📞 ${escapeHtml(card.phone ?? "")}`);
  if (card.paymentMethod) out.push(`💳 ${escapeHtml(card.paymentMethod)}`);
  if (card.notes) out.push(`📝 ${escapeHtml(card.notes)}`);
  return out.join("\n");
}

export const STATUS_LABELS: Record<string, string> = {
  new: "🆕 חדשה", preparing: "👨‍🍳 בהכנה", ready: "✅ מוכנה", out: "🛵 יצאה למשלוח", done: "📦 נמסרה", cancelled: "❌ בוטלה",
};

export const CUSTOMER_STATUS_MESSAGES: Record<string, (id: number, pickup: boolean) => string> = {
  preparing: (id) => `👨‍🍳 ההזמנה #${id} בהכנה!`,
  ready: (id, pickup) => pickup ? `✅ ההזמנה #${id} מוכנה לאיסוף. מחכים לך!` : `✅ ההזמנה #${id} מוכנה ותצא אליך עוד רגע.`,
  out: (id) => `🛵 ההזמנה #${id} יצאה אליך. בתיאבון!`,
  cancelled: (id) => `ההזמנה #${id} בוטלה. לשאלות אפשר לכתוב כאן.`,
};

export function formatTicketHtml(orderId: number, card: PricedCard, source: string, status = "new", menu: Menu = DEFAULT_MENU): string {
  const time = new Date().toLocaleTimeString("he-IL", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });
  const out: string[] = [
    `🔔🔔 <b>הזמנה #${orderId}</b> 🔔🔔`,
    `${card.fulfillment === "delivery" ? "🛵 משלוח" : "🥡 איסוף עצמי"} · 🕐 ${time} · ${source === "web" ? "אתר" : "טלגרם"}`,
    `סטטוס: <b>${STATUS_LABELS[status] ?? status}</b>`,
  ];
  // Group lines by kitchen station (menu category), in menu order.
  for (const cat of menu.categories) {
    const lines = card.lines.filter((l) => cat.items.some((i) => i.id === l.menuId));
    if (!lines.length) continue;
    out.push("", `${categoryEmoji(menu, lines[0].menuId)} <b>${escapeHtml(cat.name)}</b>`);
    for (const l of lines) {
      out.push(`<b>${l.qty}× ${escapeHtml(l.name)}</b>${l.sizeLabel ? ` — ${escapeHtml(l.sizeLabel)}` : ""}`);
      for (const e of l.extras) out.push(`   ➕ ${escapeHtml(e.name)}`);
      if (l.note) out.push(`   ⚠️ <b>${escapeHtml(l.note)}</b>`);
    }
  }
  const orphan = card.lines.filter((l) => !menu.categories.some((c) => c.items.some((i) => i.id === l.menuId)));
  for (const l of orphan) out.push(`<b>${l.qty}× ${escapeHtml(l.name)}</b>`);
  if (card.notes) out.push("", `📝 <b>הערה להזמנה:</b> ${escapeHtml(card.notes)}`);
  out.push("", "━━━━━━━━━━━━━━");
  out.push(`👤 ${escapeHtml(card.customerName ?? "")} · 📞 ${escapeHtml(card.phone ?? "")}`);
  if (card.fulfillment === "delivery" && card.address) out.push(`📍 ${escapeHtml(card.address)}`);
  out.push(`💰 <b>${card.total}₪</b>${card.paymentMethod ? ` · 💳 ${escapeHtml(card.paymentMethod)}` : " · תשלום במקום"}`);
  return out.join("\n");
}

export async function createOrder(botId: number, card: PricedCard, source: "telegram" | "web", customerChatId: string | null) {
  if (!cardIsComplete(card)) throw new Error(`order incomplete: ${[...card.missing, ...card.problems].join(", ")}`);
  const [order] = await db.insert(restaurantOrdersTable).values({
    botId, source, customerChatId,
    customerName: card.customerName!, phone: card.phone!, fulfillment: card.fulfillment!,
    address: card.address, items: JSON.stringify(card.lines), notes: card.notes,
    paymentMethod: card.paymentMethod, subtotal: card.subtotal, deliveryFee: card.deliveryFee, total: card.total,
  }).returning();
  return order;
}

export function orderToCard(o: typeof restaurantOrdersTable.$inferSelect): PricedCard {
  return {
    lines: JSON.parse(o.items) as PricedLine[],
    fulfillment: o.fulfillment as "delivery" | "pickup", customerName: o.customerName, phone: o.phone,
    address: o.address, notes: o.notes, paymentMethod: o.paymentMethod,
    subtotal: o.subtotal, deliveryFee: o.deliveryFee, total: o.total, missing: [], problems: [],
  };
}

// ─── Generic capture agents ──────────────────────────────────────────────────

export interface GenericTurnResult { reply: string; captured: Record<string, string>; complete: boolean; model: string }

export async function runGenericTurn(
  tpl: AgentTemplate,
  bot: Pick<CustomerBot, "businessName" | "businessInfo">,
  history: HistoryMsg[],
  captured: Record<string, string>,
  userText: string,
): Promise<GenericTurnResult> {
  const fields = tpl.capture.map((f) => `- ${f.key}: ${f.label}${f.required ? " (חובה)" : " (רשות)"}`).join("\n");
  const system = `${tpl.role}
את/ה מייצג/ת את "${bot.businessName}". עברית טבעית, קצר (1–3 משפטים), חם ואנושי, שאלה אחת בכל פעם.

מידע העסק (המקור היחיד לעובדות — אסור להמציא):
${bot.businessInfo || "(לא הוגדר)"}

שדות לאיסוף:
${fields}
נאסף עד כה: ${JSON.stringify(captured)}

כשכל שדות החובה נאספו — סכם בקצרה ללקוח שהפרטים הועברו לצוות ושיחזרו אליו, והחזר complete=true. אם הלקוח רק שואל שאלה שיש עליה תשובה במידע — פשוט ענה, אין חובה לאסוף פרטים.
החזר JSON בלבד: {"reply":"...","captured":{"key":"value"},"complete":false}
captured = כל מה שנאסף עד עכשיו (מלא, לא רק שינוי).`;
  const { data, model } = await chatJson<{ reply?: string; captured?: Record<string, unknown>; complete?: boolean }>(
    [{ role: "system", content: system }, ...trimHistory(history), { role: "user", content: userText }],
    900,
  );
  const next: Record<string, string> = { ...captured };
  for (const f of tpl.capture) {
    const v = clean(data.captured?.[f.key]);
    if (v) next[f.key] = v;
  }
  if (next.phone) next.phone = normalizePhone(next.phone) ?? next.phone;
  const requiredDone = tpl.capture.filter((f) => f.required).every((f) => next[f.key]);
  return {
    reply: (data.reply ?? "").trim() || "סליחה, לא הבנתי — אפשר לנסח שוב?",
    captured: next,
    complete: Boolean(data.complete) && requiredDone,
    model,
  };
}

export function formatHandoffHtml(tpl: AgentTemplate, captured: Record<string, string>, from: string): string {
  const rows = tpl.capture.filter((f) => captured[f.key]).map((f) => `<b>${escapeHtml(f.label)}:</b> ${escapeHtml(captured[f.key])}`);
  return [`${tpl.emoji} <b>${escapeHtml(tpl.handoffTitle)}</b>`, `מאת: ${escapeHtml(from)}`, "", ...rows].join("\n");
}
