/**
 * Agent catalog — the customer-facing agent templates that actually run
 * (Telegram arsenal + web order desk). Each template is seeded into the
 * `agents` table at startup so it appears in Agent Repo / Agent Specs.
 */
import { db, agentsTable } from "@workspace/db";
import { logger } from "../lib/logger";

export type AgentKind =
  | "restaurant_orders"
  | "customer_support"
  | "booking"
  | "lead_qualifier"
  | "reviews"
  | "client_onboarding";

export interface CaptureField {
  key: string;
  label: string;
  required: boolean;
}

export interface AgentTemplate {
  kind: AgentKind;
  name: string;
  emoji: string;
  category: string;
  description: string;
  capabilities: string[];
  tags: string[];
  /** Role + rules; the engine appends business info, JSON contract and state. */
  role: string;
  /** For generic engine: what the agent must collect before handing off. */
  capture: CaptureField[];
  /** Hebrew label of what is sent to the owner when capture completes. */
  handoffTitle: string;
}

export const AGENT_TEMPLATES: AgentTemplate[] = [
  {
    kind: "restaurant_orders",
    name: "סוכן הזמנות למסעדה / פיצריה",
    emoji: "🍕",
    category: "customer-service",
    description:
      "מקבל הזמנות בטלגרם בשיחה טבעית בעברית, בונה כרטיס הזמנה חי מתוך התפריט (מחירים מחושבים בשרת), מבקש אישור לקוח בכפתור ושולח בון למטבח עם כפתורי סטטוס ועדכון אוטומטי ללקוח.",
    capabilities: ["telegram", "order-card", "menu-pricing", "kitchen-ticket", "status-updates", "contact-share"],
    tags: ["customer-service", "telegram", "restaurant", "pizzeria-order", "human-in-the-loop"],
    role: "", // restaurant engine builds its own prompt
    capture: [],
    handoffTitle: "הזמנה חדשה",
  },
  {
    kind: "customer_support",
    name: "סוכן שירות לקוחות 24/7",
    emoji: "💬",
    category: "customer-service",
    description:
      "עונה על שאלות לקוחות רק מתוך מידע העסק (שעות, מיקום, מדיניות, מחירים). כשאין תשובה או שהלקוח מבקש נציג — אוסף פרטים ומעביר פנייה מסודרת לבעל העסק.",
    capabilities: ["telegram", "faq", "grounded-answers", "escalation"],
    tags: ["customer-service", "telegram", "faq", "human-in-the-loop"],
    role:
      "אתה נציג שירות לקוחות של העסק. עונה קצר, חם ומדויק, רק על סמך 'מידע העסק'. אם התשובה לא מופיעה במידע — אל תמציא; אמור שתעביר לבעל העסק ואסוף שם, טלפון ותיאור הפנייה.",
    capture: [
      { key: "name", label: "שם", required: true },
      { key: "phone", label: "טלפון", required: true },
      { key: "issue", label: "תיאור הפנייה", required: true },
    ],
    handoffTitle: "פנייה שדורשת מענה אנושי",
  },
  {
    kind: "booking",
    name: "סוכן קביעת תורים",
    emoji: "📅",
    category: "customer-service",
    description:
      "מתאם בקשת תור: שירות, תאריך ושעה מועדפים, שם וטלפון. בודק מול שעות הפעילות שבמידע העסק ושולח בקשת תור לאישור בעל העסק.",
    capabilities: ["telegram", "scheduling-request", "hours-check", "owner-approval"],
    tags: ["customer-service", "telegram", "booking", "human-in-the-loop"],
    role:
      "אתה מזכיר/ה של העסק שמתאם/ת תורים. הצע רק שעות בתוך שעות הפעילות שבמידע העסק. אל תאשר תור סופית — אמור שהבקשה נשלחת לאישור ושיחזרו ללקוח.",
    capture: [
      { key: "service", label: "שירות", required: true },
      { key: "preferred_time", label: "מועד מועדף", required: true },
      { key: "name", label: "שם", required: true },
      { key: "phone", label: "טלפון", required: true },
    ],
    handoffTitle: "בקשת תור חדשה",
  },
  {
    kind: "lead_qualifier",
    name: "סוכן לידים ומכירות",
    emoji: "🎯",
    category: "sales",
    description:
      "מקבל פניות מתעניינים, מציג את השירותים מתוך מידע העסק, מסנן לפי צורך, תקציב ולוח זמנים ושולח לבעל העסק ליד חם עם ציון התאמה.",
    capabilities: ["telegram", "lead-qualification", "scoring", "owner-handoff"],
    tags: ["sales", "telegram", "leads", "autonomous"],
    role:
      "אתה איש מכירות אדיב של העסק. הבן מה הלקוח צריך, הצג רק שירותים שמופיעים במידע העסק, ושאל על תקציב ולוח זמנים בעדינות. לא מבטיח הנחות או מחירים שלא מופיעים במידע.",
    capture: [
      { key: "need", label: "צורך", required: true },
      { key: "budget", label: "תקציב", required: false },
      { key: "timeline", label: "לוח זמנים", required: false },
      { key: "name", label: "שם", required: true },
      { key: "phone", label: "טלפון", required: true },
    ],
    handoffTitle: "ליד חדש",
  },
  {
    kind: "reviews",
    name: "סוכן משוב וביקורות",
    emoji: "⭐",
    category: "customer-service",
    description:
      "אוסף משוב אחרי שירות/הזמנה: ציון 1–5 וסיבה. לקוח מרוצה מקבל הזמנה לדרג בגוגל (אם הוגדר קישור), לקוח לא מרוצה מועבר מיד לבעל העסק לטיפול.",
    capabilities: ["telegram", "nps", "review-routing", "service-recovery"],
    tags: ["customer-service", "telegram", "reviews", "autonomous"],
    role:
      "אתה אוסף משוב בשם העסק. שאל ציון 1–5 ומה היה טוב או מה אפשר לשפר. אם הציון 4–5 והמידע כולל קישור לביקורת — הזמן בנימוס לדרג. אם 1–3 — התנצל בכנות, אל תתווכח, ואסוף טלפון כדי שבעל העסק יחזור.",
    capture: [
      { key: "score", label: "ציון", required: true },
      { key: "feedback", label: "משוב", required: true },
      { key: "phone", label: "טלפון (במשוב שלילי)", required: false },
    ],
    handoffTitle: "משוב לקוח",
  },
  {
    kind: "client_onboarding",
    name: "סוכן קליטת לקוח חדש",
    emoji: "🧭",
    category: "operations",
    description:
      "מקבל לקוח עסקי חדש: אוסף פרטי עסק, איש קשר, מטרות, מערכות קיימות וערוצי תקשורת, ושולח תיק קליטה מסודר.",
    capabilities: ["telegram", "intake", "structured-brief"],
    tags: ["operations", "telegram", "onboarding", "autonomous"],
    role:
      "אתה מנהל/ת קליטה של לקוחות חדשים. שאל שאלה אחת בכל פעם, בטון מקצועי וחם, עד שכל הפרטים נאספו. בסוף הצג סיכום קצר.",
    capture: [
      { key: "business", label: "שם העסק ותחום", required: true },
      { key: "contact", label: "איש קשר", required: true },
      { key: "phone", label: "טלפון", required: true },
      { key: "goals", label: "מטרות", required: true },
      { key: "systems", label: "מערכות קיימות", required: false },
    ],
    handoffTitle: "תיק קליטה של לקוח חדש",
  },
];

export function getTemplate(kind: string): AgentTemplate | undefined {
  return AGENT_TEMPLATES.find((t) => t.kind === kind);
}

/** Insert catalog agents that don't exist yet (matched by name). Never updates. */
export async function seedAgentCatalog(): Promise<void> {
  try {
    const existing = await db.select({ name: agentsTable.name }).from(agentsTable);
    const names = new Set(existing.map((a) => a.name));
    const missing = AGENT_TEMPLATES.filter((t) => !names.has(t.name));
    if (!missing.length) return;
    await db.insert(agentsTable).values(
      missing.map((t) => ({
        name: t.name,
        description: t.description,
        category: t.category,
        status: "active",
        iconEmoji: t.emoji,
        capabilities: JSON.stringify(t.capabilities),
        tags: JSON.stringify(t.tags),
        model: "groq/openai/gpt-oss-120b",
        temperature: 0.3,
        maxTokens: 1200,
        systemPrompt: t.role || "סוכן הזמנות: מנהל שיחה, בונה כרטיס הזמנה מתוך התפריט, שולח בון למטבח רק אחרי אישור לקוח.",
        responseFormat: "json",
        memoryType: "conversation",
        triggerType: "telegram",
      })),
    );
    logger.info({ added: missing.map((m) => m.name) }, "[agent-catalog] seeded agents");
  } catch (err) {
    logger.error({ err }, "[agent-catalog] seed failed");
  }
}

// ─── Default restaurant menu (demo — replace with the real menu in the UI) ───

export interface MenuSize { key: string; label: string; price: number }
export interface MenuExtra { id: string; name: string; price: number | Record<string, number> }
export interface MenuChoiceGroup { id: string; name: string; required: boolean; options: { id: string; name: string; price: number }[] }
export interface MenuItem {
  id: string;
  name: string;
  description?: string;
  price?: number;
  sizes?: MenuSize[];
  choices?: MenuChoiceGroup[];
  extras?: MenuExtra[];
  /** Other words customers use for this item (e.g. "ברד"). */
  aliases?: string[];
  /** Ingredients the customer may ask to leave out (goes into the line note). */
  removable?: string[];
  available?: boolean;
}
export interface Menu {
  currency: string;
  deliveryFee: number;
  minOrderForDelivery: number;
  /** false = the bot takes pickup orders only; delivery requests are redirected. */
  deliveryEnabled?: boolean;
  /** What to tell a customer who wants delivery when deliveryEnabled is false. */
  deliveryRedirect?: string;
  categories: { name: string; items: MenuItem[] }[];
}

// NoNa (פיצה נונה | אילת) — from its Tabit pickup menu (tabitisrael.co.il, siteName=nonapizza), Dec 2026.
// NoNa has no own delivery in the bot: delivery goes through Wolt / Ba Li BeClick, the bot takes pickup orders.
// [id, name, price on half, price on whole pizza]
const NONA_TOPPINGS: [string, string, number, number][] = [
  ["green_olives", "זיתים ירוקים", 3, 5], ["kalamata", "קלמטה", 3, 5], ["garlic_confit", "שום קונפי", 3, 5],
  ["pesto", "פסטו", 3, 5], ["artichoke", "ארטישוק", 3, 5], ["corn", "תירס", 3, 5], ["red_onion", "בצל סגול", 3, 5],
  ["mushrooms", "פטריות", 3, 5], ["stracciatella", "סטרצ'טלה", 10, 10], ["extra_cheese", "אקסטרה גבינה", 3, 5],
  ["bulgarian", "גבינה בולגרית", 10, 10], ["hot_pepper", "פלפל חריף", 3, 3], ["tomato", "עגבניה", 3, 3],
];
const MARGHERITA_EXTRAS: MenuExtra[] = [
  ...NONA_TOPPINGS.map(([id, name, , whole]) => ({ id: `${id}_all`, name: `${name} (על כל הפיצה)`, price: whole })),
  ...NONA_TOPPINGS.map(([id, name, half]) => ({ id: `${id}_right`, name: `${name} (חצי ימין)`, price: half })),
  ...NONA_TOPPINGS.map(([id, name, half]) => ({ id: `${id}_left`, name: `${name} (חצי שמאל)`, price: half })),
];

export const DEFAULT_MENU: Menu = {
  currency: "₪",
  deliveryFee: 0,
  minOrderForDelivery: 0,
  deliveryEnabled: false,
  deliveryRedirect: "משלוחים של נונה יוצאים דרך וולט (https://wolt.com/he/isr/eilat/restaurant/pyzh-nwnh) או דרך אפליקציית בא לי בקליק. בבוט מזמינים לאיסוף עצמי.",
  categories: [
    {
      name: "פיצות (מגש ניו יורקי)",
      items: [
        { id: "margherita_nyc", name: "מרגריטה NYC", description: "רוטב אדום, מוצרלה, פרמזן, אורגנו טרי ובזיליקום. אפשר תוספות על כל הפיצה או על חצי", price: 60, extras: MARGHERITA_EXTRAS, removable: ["פרמזן", "בזיליקום"] },
        { id: "dirty_shroom", name: "דירטי משרום", description: "קרם שמנת פורטבלו, מוצרלה, פרמזן, אורגנו טרי, כמהין ובזיליקום", price: 74, removable: ["איולי כמהין", "פרמזן", "בזיליקום"] },
        { id: "soho", name: "סוהו", description: "קרם פרמזן, ארטישוק, שום קונפי, בצל סגול, אורגנו טרי, זיתי קלמטה, מוצרלה ופרמזן", price: 74, removable: ["ארטישוק", "בצל סגול", "קלמטה", "שום קונפי", "פרמזן", "בזיליקום"] },
        { id: "goldigerit", name: "גולדיגרית", description: "קרם תירס, גרעיני תירס, פרמזן, אורגנו טרי, בזיליקום, עירית ודבש חריף", price: 74, removable: ["דבש חריף", "פרמזן", "בזיליקום"] },
        { id: "fresca_stracciatella", name: "פרסקה סטרצ'טלה", description: "רוטב אדום, סטרצ'טלה, פרמזן, אורגנו טרי, דבש חריף ובזיליקום", price: 74, removable: ["דבש חריף", "פרמזן", "בזיליקום"] },
        { id: "sweet_crunch", name: "סוויט & קראנץ'", description: "קרם בטטה, מוצרלה, פרמזן, אורגנו טרי, צ'דר ופסטו", price: 74, removable: ["פרמזן", "בזיליקום"] },
        { id: "green_light", name: "גרין לייט", description: "קרם פרמזן, רוטב פיסטוק, מוצרלה, סטרצ'טלה ודבש חריף", price: 74, removable: ["דבש חריף", "בזיליקום", "פרמזן"] },
      ],
    },
    {
      name: "פסטות",
      items: [
        { id: "lemonela", name: "Lemonela (למונלה)", description: "פטוצ'יני חמאה, שום, בזיליקום, פאן גרטטה, אורגנו טרי, לימון ופרמזן", price: 56, removable: ["פאן גרטטה", "בזיליקום", "פרמזן"] },
        { id: "red_hot_chili", name: "רד הוט צ'ילי", description: "ריגטוני, שמן זית, עגבניות, שום, צ'ילי, בזיליקום ובוראטה", price: 56, removable: ["פרמזן", "בזיליקום"] },
        { id: "black_pepper", name: "בלאק פפר", description: "לינגוויני, פלפל שחור, ציר פרמזן ופקורינו", price: 56, removable: ["פרמזן"] },
        { id: "ginger_manhattan", name: "הג'ינג'ית ממנהטן", description: "רדיאטורה שמנת, קרם בטטה, שקדים, מרווה ופרמזן", price: 56, removable: ["פרמזן", "שקדים"] },
        { id: "gnocchi_butter", name: "ניוקי באטר", description: "ניוקי ברוטב חמאה, מרווה, ארטישוק, תרד ופאן גרטטה", price: 56, removable: ["פרמזן"] },
        { id: "vodka_time", name: "וודקה טיים", description: "ריגטוני, שום, עגבניות, וודקה, שמנת, צ'ילי, מוצרלה פרסקה, פסטו ופרמזן", price: 56, removable: ["פסטו", "פרמזן"] },
        { id: "mac_cheese", name: "מאק אנד צ'יז", description: "ריגטוני, קרם צ'דר, פרמזן ופקורינו", price: 56, removable: ["פרמזן"] },
        { id: "olive_beach", name: "אוליב ביץ'", description: "פטוצ'יני, שמן זית, שום, צ'ילי, ארטישוק אלה רומנה, אורגנו טרי ולימון", price: 56, removable: ["צ'ילי", "פרמזן"] },
        {
          id: "build_pasta", name: "פסטה בהרכבה", description: "בוחרים סוג פסטה ורוטב", price: 48, removable: ["פרמזן"],
          choices: [
            { id: "pasta", name: "סוג פסטה", required: true, options: [
              { id: "linguine", name: "לינגוויני", price: 0 }, { id: "fettuccine", name: "פטוצ'יני", price: 0 },
              { id: "rigatoni", name: "ריגטוני", price: 0 }, { id: "radiatore", name: "רדיאטורה", price: 0 },
              { id: "ravioli", name: "רביולי גבינה", price: 8 }, { id: "tortellini", name: "טורטליני קרם תירס", price: 8 },
              { id: "gnocchi", name: "ניוקי", price: 8 },
            ] },
            { id: "sauce", name: "רוטב", required: true, options: [
              { id: "pomodoro", name: "פומודורו", price: 0 }, { id: "alfredo", name: "אלפרדו", price: 0 },
              { id: "rosa", name: "רוזה", price: 0 }, { id: "alfredo_mushroom", name: "אלפרדו פטריות", price: 0 },
            ] },
          ],
        },
      ],
    },
    {
      name: "סלטים",
      items: [
        { id: "caesar_club", name: "סיזר קלאב", description: "חסה, קרוטונים, פרמזן, רוטב קיסר", price: 48 },
        { id: "tomato_street", name: "טומטו סטריט", description: "שרי צבעוני, זיתי קלמטה, בוראטה, פסטו, שמן זית, לימון, בלסמי", price: 48 },
        { id: "east_side", name: "איסט סייד", description: "מלפפון, שרי צבעוני, בצל סגול, זיתי קלמטה, פטה, שמן זית, לימון", price: 48 },
      ],
    },
    {
      name: "דיפים",
      items: [
        { id: "dip_garlic_aioli", name: "איולי שום קונפי", price: 3 },
        { id: "dip_hot_honey", name: "הוט האני", price: 3 },
        { id: "dip_marinara", name: "מרינרה סוס", price: 3 },
      ],
    },
    {
      name: "שתייה קלה",
      items: [
        { id: "cola", name: "קולה פחית", aliases: ["קוקה קולה", "קולה"], price: 12 },
        { id: "cola_zero", name: "קולה זירו פחית", price: 12 },
        { id: "sprite", name: "ספרייט פחית", price: 12 },
        { id: "sprite_zero", name: "ספרייט זירו פחית", price: 12 },
        { id: "fanta", name: "פנטה פחית", price: 12 },
        { id: "grapes", name: "ענבים", price: 12 },
        { id: "strawberry_banana", name: "תות בננה", price: 12 },
        { id: "nestea", name: "נסטי", price: 12 },
        { id: "soda", name: "סודה", price: 10 },
        { id: "water", name: "מים מינרליים", aliases: ["מים", "בקבוק מים"], price: 10 },
      ],
    },
    {
      name: "גלידות סופט-סרב",
      items: [
        { id: "softserve_classic", name: "סופט-סרב אמריקאי", description: "גלידת סופט-סרב שמיוצרת במקום", aliases: ["גלידה", "סופט", "סופט סרב"], price: 10 },
        { id: "softserve_dubai", name: "סופט-סרב דובאי", description: "קרם פיסטוק, קדאיף ושוקולד חלב", aliases: ["דובאי", "גלידה דובאי"], price: 28 },
        { id: "softserve_pineapple", name: "סופט-סרב אננס קוקוס", description: "אננס וקוקוס", aliases: ["אננס", "קוקוס"], price: 22 },
        { id: "softserve_strawberry", name: "סופט-סרב תות פטל", description: "תותים וקראנץ' פטל", aliases: ["תות", "פטל"], price: 22 },
        { id: "croissant_icecream", name: "קרואסון גלידה", description: "קרואסון חמאה ממולא גלידה", aliases: ["קרואסון"], price: 26 },
      ],
    },
    {
      name: "בירה ומרגריטה",
      items: [
        { id: "estrella_draft", name: "בירה חבית אסטרלה דאם 330 מ״ל", description: "אלכוהול — מגיל 18", aliases: ["בירה", "אסטרלה"], price: 16 },
        { id: "frozen_margarita_alc", name: "מרגריטה אלכוהולית קפואה 330 מ״ל", description: "אלכוהול — מגיל 18", aliases: ["מרגריטה עם אלכוהול"], price: 16 },
        { id: "frozen_margarita", name: "מרגריטה קפואה (ללא אלכוהול) 330 מ״ל", description: "ברד מרגריטה קפוא ומרענן", aliases: ["ברד", "ברד מרגריטה", "סלאש"], price: 10 },
      ],
    },
    {
      name: "שונות",
      items: [{ id: "cutlery", name: "סכו\"ם", price: 0 }],
    },
  ],
};

export const NONA_BUSINESS_INFO = `שם: NoNa — New York Style Pizza, אילת
מיקום: מתחם שבעת הכוכבים, אילת (ניווט בוויז: https://waze.com/ul/hsv2b5kk60)
כשרות: כשר למהדרין
שעות: א'-ה' 12:00-24:00 | מוצ"ש 19:00-24:00
ישיבה: 350 מקומות, אין צורך בהזמנת מקום
פיצות: מגש ניו יורקי, בצק דק עם שוליים פריכים
משלוחים: דרך וולט או אפליקציית בא לי בקליק. בבוט מזמינים לאיסוף עצמי בלבד
תשלום: במקום, בעת האיסוף
קינוחים: גלידות סופט-סרב (מיוצרות במקום) — אפשר להזמין לאיסוף
אינסטגרם: instagram.com/nona_eilat`;
