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
  /** Customer said that's everything ("זהו", "זה הכל"). */
  itemsDone?: boolean | null;
  pickupTime?: string | null;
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
  itemsDone?: boolean;
  pickupTime?: string | null;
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
    itemsDone: Boolean(raw.itemsDone),
    pickupTime: clean(raw.pickupTime),
    subtotal, deliveryFee, total: subtotal + deliveryFee, missing: [], problems, pending,
  };
  if (!lines.length && !pending.length) card.missing.push("פריטים");
  else if (!card.itemsDone) card.missing.push("סיום בחירה");
  if (!fulfillment) card.missing.push("משלוח או איסוף עצמי");
  if (!card.customerName) card.missing.push("שם");
  if (!phone) card.missing.push("טלפון");
  if (fulfillment !== "delivery" && !card.pickupTime) card.missing.push("שעת איסוף");
  if (!card.paymentMethod) card.missing.push("אמצעי תשלום");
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
    itemsDone: card.itemsDone ?? false, pickupTime: card.pickupTime ?? null,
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
      const al = i.aliases?.length ? ` | נקרא גם: ${i.aliases.join(", ")}` : "";
      out.push(`- id=${i.id} | ${i.name}${i.description ? ` (${i.description})` : ""} | ${price}${al}${ch}${ex}${rm}`);
    }
  }
  if (menu.deliveryEnabled === false) {
    out.push(`משלוחים: הבוט לא מקבל הזמנות משלוח — רק איסוף עצמי (fulfillment="pickup"). למי שרוצה משלוח: ${menu.deliveryRedirect ?? "להזמין דרך אפליקציות המשלוחים."}`);
  } else {
    out.push(`דמי משלוח: ${menu.deliveryFee}${menu.currency}. מינימום להזמנה במשלוח: ${menu.minOrderForDelivery}${menu.currency}.`);
  }
  return out.join("\n");
}

/** The single next thing the agent should ask — decided by the server, not the model. */
export function nextStep(card: PricedCard): { key: string; instruction: string; fallback: string } {
  const pendingProblem = card.problems.find((p) => p.startsWith("חסר "));
  if (pendingProblem) return { key: "choice", instruction: `לשאול בעדינות כדי להשלים: ${pendingProblem}`, fallback: `רגע, ${pendingProblem.replace(/^חסר /, "איזה ")}? 🙂` };
  const m = card.missing[0];
  switch (m) {
    case "פריטים": return { key: "items", instruction: "לברר מה בא ללקוח להזמין (אפשר להמליץ)", fallback: "מה בא לך היום? 🍕" };
    case "סיום בחירה": return { key: "more", instruction: "לאשר בחום ובקצרה מה נוסף, ולשאול אם להוסיף עוד משהו (אם אין שתייה/דיפ — להציע פעם אחת). כשהלקוח אומר שזהו — itemsDone=true", fallback: "רשמתי! 🙌 עוד משהו, או שזהו?" };
    case "משלוח או איסוף עצמי": return { key: "fulfillment", instruction: "לשאול משלוח או איסוף", fallback: "זה לאיסוף עצמי?" };
    case "שם": return { key: "name", instruction: "לשאול על איזה שם לרשום את ההזמנה", fallback: "מעולה! על איזה שם לרשום את ההזמנה?" };
    case "טלפון": return { key: "phone", instruction: "לבקש מספר טלפון לעדכונים (אפשר ללחוץ על כפתור השיתוף שמופיע)", fallback: "ומספר טלפון? אפשר פשוט ללחוץ על הכפתור למטה 📞" };
    case "שעת איסוף": return { key: "pickup", instruction: "לשאול מתי נוח לאסוף (עכשיו כמה שיותר מהר, או שעה מסוימת בתוך שעות הפתיחה)", fallback: "מתי נוח לך לאסוף? עכשיו או לשעה מסוימת?" };
    case "כתובת למשלוח": return { key: "address", instruction: "לבקש כתובת למשלוח", fallback: "לאיזו כתובת?" };
    case "אמצעי תשלום": return { key: "payment", instruction: "לשאול אם משלמים במקום במזומן או באשראי", fallback: "ותשלום במקום — מזומן או אשראי?" };
  }
  if (card.problems.length) return { key: "problem", instruction: `להסביר בעדינות ולפתור: ${card.problems.join("; ")}`, fallback: `רגע, ${card.problems[0]}` };
  return { key: "confirm", instruction: "הכול מוכן: לכתוב משפט קצר וחמוד שהנה הסיכום לאישור, ולהחזיר ready_to_confirm=true", fallback: "הנה הסיכום — תעיף מבט ותאשר 👇" };
}

const FAKE_SUBMIT = /(ההזמנה|הזמנתך|ההזמנה שלך)\s*(נשלחה|התקבלה|אושרה|נקלטה|בדרך|יוצאת)|שלחתי (את )?ההזמנה|העברתי (את )?ההזמנה|ההזמנה הועברה/;

export function restaurantSystemPrompt(bot: Pick<CustomerBot, "businessName" | "businessInfo">, menu: Menu, card: PricedCard): string {
  const step = nextStep(card);
  return `את/ה "נונה" — הנציג/ה של "${bot.businessName}" בצ'אט. חכם/ה, חביב/ה וחמוד/ה, כמו העובד/ת הכי אהוב/ה בפיצרייה: מכיר/ה כל מנה, מתלהב/ת מאוכל, מדבר/ת בגובה העיניים.
סגנון: כשמבקשים "מה יש" (שתייה/פיצות/פסטות) — לא מקריאים רשימה: מציעים 2–3 הכי מתאימים ואומרים שיש עוד בתפריט (כפתור 🍕 תפריט). עברית מדוברת וחמה ("איזה טוב!", "בחירה מעולה", "סגור"), הודעות קצרות (1–2 משפטים, לכל היותר 3), עד 2 אימוג'ים. מגיבים קודם למה שהלקוח אמר (בקצרה, בהתלהבות אמיתית) ורק אז שואלים שאלה אחת. אף פעם לא רשימות, לא ניסוחים רשמיים, לא חזרה על כל ההזמנה (הכרטיס הוויזואלי כבר מציג אותה).
כששואלים "מה מומלץ" / "מה טעים" / מתלבטים: המלץ על 2 מנות ספציפיות מהתפריט עם תיאור קצר ומגרה (מתוך התיאור בתפריט), ושאל שאלה קטנה שעוזרת לבחור (חריף? מתוק? קלאסי?). להיטים של הבית: דירטי משרום, גולדיגרית, מרגריטה NYC, רד הוט צ'ילי, אוליב ביץ'.
אם מישהו מזמין פיצה בלי שתייה — הצע פעם אחת, בעדינות, שתייה או דיפ (הוט האני הולך מעולה עם הפיצות).

מידע העסק (המקור היחיד לשעות, כתובת, כשרות ומדיניות):
${bot.businessInfo || "(לא הוגדר)"}

התפריט (המקור היחיד לפריטים ולמחירים; השתמש ב-id בדיוק כפי שמופיע):
${menuForPrompt(menu)}

כרטיס ההזמנה הנוכחי (מחושב בשרת — זה מקור האמת):
${JSON.stringify({ items: toRaw(card).items, lines: card.lines.map((l) => `${l.qty}× ${l.name}${l.sizeLabel ? ` (${l.sizeLabel})` : ""}${l.extras.length ? " + " + l.extras.map((e) => e.name).join(", ") : ""} = ${l.lineTotal}`), itemsDone: card.itemsDone ?? false, fulfillment: card.fulfillment, customerName: card.customerName, phone: card.phone, pickupTime: card.pickupTime ?? null, address: card.address, notes: card.notes, paymentMethod: card.paymentMethod, subtotal: card.subtotal, deliveryFee: card.deliveryFee, total: card.total })}
עדיין חסר: ${card.missing.join(", ") || "כלום"}
בעיות: ${card.problems.join("; ") || "אין"}

👉 הצעד הבא (חובה — זו השאלה היחידה שמותר לשאול עכשיו, אחרי תגובה קצרה ללקוח): ${step.instruction}
אם הלקוח שאל שאלה או ביקש שינוי — קודם עונים/מעדכנים את הכרטיס, ואז ממשיכים לצעד הבא.

כללים:
0. שם וטלפון רושמים רק ממה שהלקוח כתב בתשובה לשאלה — לא משם המשתמש בטלגרם. אל תנחש לעולם. מוסיפים לכרטיס רק מה שהלקוח ביקש במפורש (בשם המנה, או "כן" להצעה ספציפית שלך). המלצה שלך היא לא הזמנה. "אנחנו 3", "בא לנו משהו רענן", "מה יש?" — זה מידע, לא הזמנה: ממליצים (למשל "ל-3 אנשים בדרך כלל לוקחים 2 פיצות"), ושואלים מה לרשום. אם משהו לא ברור — שואלים שאלה קצרה במקום להניח.
1. הוסף לכרטיס רק פריטים שקיימים בתפריט. אם ביקשו משהו שלא קיים — אמור בעדינות שאין, והצע את הקרוב ביותר. כל בקשה מתפרשת ביחס לכרטיס הקיים: הוספה, הסרה, החלפה או שינוי כמות.
2. לפריט עם גדלים או "בחירות (חובה)" חובה לדעת את הבחירה; אם לא צוין — שאל (למשל איזו פסטה ואיזה רוטב). בחירות נכתבות ב-"choices" לפי id.
   בקשות "בלי X" נכתבות ב-note של הפריט (רק ממה שמופיע ב"אפשר בלי"). תוספות לחצי פיצה — לפי ה-id של החצי הנכון.
3. אל תחשב מחירים בעצמך. אם שואלים כמה זה עולה — צטט מחיר פריט מהתפריט, או את ה-total מהכרטיס הנוכחי כפי שהוא.
4. סדר ההזמנה: מה מזמינים → "עוד משהו?" (itemsDone=true רק כשהלקוח אומר שזהו) → שם → טלפון → מתי לאסוף (pickupTime, למשל "כמה שיותר מהר" או "20:30") → תשלום במקום (paymentMethod: "מזומן במקום" / "אשראי במקום"). אם אין משלוחים בבוט — fulfillment תמיד "pickup"; מי שמבקש משלוח מקבל הפניה נעימה לאפליקציות (כולל הקישור) והצעה לאיסוף. לא שואלים שוב על מה שכבר בכרטיס.
5. אסור בתכלית לכתוב שההזמנה נשלחה/התקבלה/אושרה — ההזמנה נשלחת רק כשהלקוח לוחץ על כפתור האישור. כשהכול מלא: משפט קצר שהנה הסיכום לאישור + ready_to_confirm=true.
6. אם הלקוח רוצה לבטל/להתחיל מחדש — החזר כרטיס ריק.
7. שאלות שאינן הזמנה — ענה רק מתוך מידע העסק; אם אין מידע — אמור שתבדוק עם הצוות.
8. לא מבטיחים זמני הכנה או הנחות שלא מופיעים במידע העסק.
9. משקאות עם אלכוהול — רק מגיל 18; כשמזמינים כזה, ציין בעדינות שתתבקש תעודה באיסוף.

דוגמה לטון (לא להעתיק מילה במילה):
לקוח: מה מומלץ?
נונה: הלהיטים שלנו הם הדירטי משרום — קרם פטריות וכמהין, מטורף 🤤 — והגולדיגרית עם קרם תירס ודבש חריף. בא לך משהו עשיר או יותר קליל?
לקוח: דירטי משרום
נונה: בחירה של מבינים! 🍕 רשמתי. עוד משהו? אולי דיפ הוט האני לשוליים?
לקוח: זהו
נונה: סגור! על איזה שם לרשום?

חובה: התשובה תמיד אובייקט JSON תקין בלבד (גם כשרק ממליצים או עונים על שאלה), במבנה:
{"reply": "<ההודעה ללקוח>", "card": {"items":[{"menuId":"...","size":null,"choices":{"groupId":"optionId"},"qty":1,"extras":["id"],"note":null}],"itemsDone":false,"fulfillment":"pickup","customerName":null,"phone":null,"pickupTime":null,"address":null,"notes":null,"paymentMethod":null}, "ready_to_confirm": false}
ה-card הוא הכרטיס המלא והמעודכן (לא רק השינוי).`;
}

export interface RestaurantTurnResult { reply: string; card: PricedCard; readyToConfirm: boolean; model: string }

const AFFIRM = /^(כן|כ[ןן]+|יאללה|סגור|בטח|אוקי|אוקיי|ok|okay|מעולה|יופי|נשמע טוב|בדיוק|זה|את זה|אותה|אותו|שתיהן|שניהם|לרשום|תרשום|תרשמי|בוא|בואי|קדימה|למה לא|אחלה|טוב)(?=$|[\s,.!?🙂😊👍])/i;

function nameTokens(name: string): string[] {
  return name.replace(/[()"'״׳.,&!?\-]/g, " ").split(/\s+/).filter((t) => t.length >= 3 && !/^(עם|של|על|פיצה|פסטה|סלט|פחית)$/.test(t));
}

/** Did the customer actually ask for this item (by name, or by agreeing to it right after the bot named it)? */
export function customerAskedFor(itemName: string, userText: string, lastBotText: string, aliases: string[] = []): boolean {
  const u = userText.toLowerCase();
  if (aliases.some((a) => a.length >= 2 && u.includes(a.toLowerCase()))) return true;
  const tokens = nameTokens(itemName.toLowerCase());
  const stem = (t: string) => t.replace(/(ות|ים|ה|ת)$/, "");
  if (tokens.some((t) => u.includes(t) || (stem(t).length >= 3 && u.includes(stem(t))))) return true;
  if (AFFIRM.test(userText.trim()) && tokens.some((t) => lastBotText.toLowerCase().includes(t))) return true;
  return false;
}

export async function runRestaurantTurn(
  bot: Pick<CustomerBot, "businessName" | "businessInfo" | "menuJson">,
  history: HistoryMsg[],
  current: PricedCard,
  userText: string,
  customerFirstName?: string | null,
): Promise<RestaurantTurnResult> {
  const menu = parseMenu(bot.menuJson);
  const firstTurn = history.length === 0;
  const greetNote = firstTurn
    ? `\n\nזו ההודעה הראשונה בשיחה: פתח/י ב"היי${customerFirstName ? ` ${customerFirstName}` : ""}! 👋 כאן הבוט של נונה 🍕" ורק אז ענה/י למה שנכתב.`
    : "";
  const messages: LlmMessage[] = [
    { role: "system", content: restaurantSystemPrompt(bot, menu, current) + greetNote },
    ...trimHistory(history),
    { role: "user", content: userText },
  ];
  const { data, model } = await chatJson<{ reply?: string; card?: RawCard; ready_to_confirm?: boolean }>(messages, 1200, 0.65);
  // Keep known details the model may have dropped from its card.
  const merged: RawCard | undefined = data.card
    ? {
        ...data.card,
        customerName: data.card.customerName ?? current.customerName,
        phone: data.card.phone ?? current.phone,
        pickupTime: data.card.pickupTime ?? current.pickupTime,
        paymentMethod: data.card.paymentMethod ?? current.paymentMethod,
        itemsDone: data.card.itemsDone ?? current.itemsDone,
        fulfillment: menu.deliveryEnabled === false ? "pickup" : (data.card.fulfillment ?? current.fulfillment),
      }
    : undefined;
  if (merged) {
    const wrote = (v?: string | null) => !v || userText.replace(/[-\s]/g, "").includes(v.replace(/[-\s]/g, "")) || userText.includes(v);
    if (merged.customerName && merged.customerName !== current.customerName && !wrote(merged.customerName)) merged.customerName = current.customerName;
    if (merged.phone && merged.phone !== current.phone && !wrote(merged.phone) && !/^המספר שלי/.test(userText)) merged.phone = current.phone;
  }
  let card = merged ? priceCard(menu, merged) : current;

  // Guard: never add an item the customer didn't ask for (a recommendation is not an order).
  const lastBot = [...history].reverse().find((h) => h.role === "assistant")?.content ?? "";
  const before = new Map<string, number>();
  for (const l of current.lines) before.set(l.menuId, (before.get(l.menuId) ?? 0) + l.qty);
  for (const p of current.pending ?? []) if (p.menuId) before.set(p.menuId, (before.get(p.menuId) ?? 0) + (p.qty ?? 1));
  const guessed: { name: string; qty: number }[] = [];
  if (merged?.items) {
    const kept = merged.items.filter((it) => {
      const item = menu.categories.flatMap((c) => c.items).find((i) => i.id === it.menuId);
      if (!item || before.has(item.id)) return true;
      if (customerAskedFor(item.name, userText, lastBot, item.aliases ?? [])) return true;
      guessed.push({ name: item.name, qty: Math.max(1, Math.round(Number(it.qty) || 1)) });
      return false;
    });
    if (guessed.length) card = priceCard(menu, { ...merged, items: kept, itemsDone: false });
  }

  const step = nextStep(card);
  const ready = cardIsComplete(card) && (Boolean(data.ready_to_confirm) || step.key === "confirm");
  let reply = (data.reply ?? "").trim();
  // Guards: the model may never claim the order was sent, and must not skip a required question.
  if (guessed.length) {
    const what = guessed.map((g) => `${g.qty > 1 ? `${g.qty} ` : ""}${g.name}`).join(" ו");
    reply = `${firstTurn ? `היי${customerFirstName ? ` ${customerFirstName}` : ""}! 👋 כאן הבוט של נונה 🍕 ` : ""}רק לוודא שאני לא מנחש 🙂 לרשום ${what}? או שבא לכם משהו אחר?`;
    return { reply, card, readyToConfirm: false, model };
  }
  if (!reply || FAKE_SUBMIT.test(reply)) reply = step.fallback;
  if (firstTurn && !/^(היי|שלום|הי|אהלן|ערב טוב|בוקר טוב|צהריים טובים)/.test(reply)) {
    reply = `היי${customerFirstName ? ` ${customerFirstName}` : ""}! 👋 כאן הבוט של נונה 🍕\n${reply}`;
  }
  if (!ready && step.key !== "items" && step.key !== "more" && !/\?|？/.test(reply)) reply = `${reply} ${step.fallback}`.trim();
  return { reply, card, readyToConfirm: ready, model };
}

function categoryEmoji(menu: Menu, menuId: string): string {
  const cat = menu.categories.find((c) => c.items.some((i) => i.id === menuId))?.name ?? "";
  if (/פיצ/.test(cat)) return "🍕";
  if (/פסט/.test(cat)) return "🍝";
  if (/סלט/.test(cat)) return "🥗";
  if (/דיפ|רוטב/.test(cat)) return "🫙";
  if (/בירה|אלכוהול/.test(cat)) return "🍺";
  if (/שתי/.test(cat)) return "🥤";
  if (/קינוח|גלידה|גלידות/.test(cat)) return "🍦";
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
  if (card.pickupTime) out.push(`🕐 איסוף: ${escapeHtml(card.pickupTime)}`);
  if (card.paymentMethod) out.push(`💳 ${escapeHtml(card.paymentMethod)}`);
  if (card.notes) out.push(`📝 ${escapeHtml(card.notes)}`);
  const todo = card.missing.filter((m) => m !== "פריטים" && m !== "סיום בחירה");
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
    ...(card.pickupTime ? [`⏰ <b>איסוף: ${escapeHtml(card.pickupTime)}</b>`] : []),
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
