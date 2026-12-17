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
export interface MenuItem {
  id: string;
  name: string;
  description?: string;
  price?: number;
  sizes?: MenuSize[];
  extras?: MenuExtra[];
  available?: boolean;
}
export interface Menu {
  currency: string;
  deliveryFee: number;
  minOrderForDelivery: number;
  categories: { name: string; items: MenuItem[] }[];
}

const PIZZA_EXTRAS: MenuExtra[] = [
  { id: "olives", name: "זיתים", price: { slice: 3, whole: 9 } },
  { id: "mushrooms", name: "פטריות", price: { slice: 3, whole: 9 } },
  { id: "onion", name: "בצל", price: { slice: 3, whole: 9 } },
  { id: "corn", name: "תירס", price: { slice: 3, whole: 9 } },
  { id: "peppers", name: "פלפל חריף", price: { slice: 3, whole: 9 } },
  { id: "tomato", name: "עגבניות", price: { slice: 3, whole: 9 } },
  { id: "extra_cheese", name: "תוספת גבינה", price: { slice: 4, whole: 12 } },
];
const PIZZA_SIZES: (slicePrice: number, wholePrice: number) => MenuSize[] = (s, w) => [
  { key: "slice", label: "משולש", price: s },
  { key: "whole", label: "פיצה שלמה 18\"", price: w },
];

export const DEFAULT_MENU: Menu = {
  currency: "₪",
  deliveryFee: 15,
  minOrderForDelivery: 60,
  categories: [
    {
      name: "פיצות ניו יורק",
      items: [
        { id: "ny_cheese", name: "ניו יורק קלאסית", description: "רוטב עגבניות, מוצרלה", sizes: PIZZA_SIZES(16, 79), extras: PIZZA_EXTRAS },
        { id: "margherita", name: "מרגריטה", description: "עגבניות, מוצרלה טרייה, בזיליקום", sizes: PIZZA_SIZES(18, 85), extras: PIZZA_EXTRAS },
        { id: "four_cheese", name: "ארבע גבינות", sizes: PIZZA_SIZES(19, 92), extras: PIZZA_EXTRAS },
        { id: "white_ricotta", name: "לבנה ריקוטה ושום", sizes: PIZZA_SIZES(19, 92), extras: PIZZA_EXTRAS },
        { id: "veggie", name: "ירקות", description: "פטריות, בצל, פלפל, זיתים", sizes: PIZZA_SIZES(19, 92), extras: PIZZA_EXTRAS },
      ],
    },
    {
      name: "פסטות",
      items: [
        { id: "pasta_rosa", name: "פסטה רוזה", price: 52 },
        { id: "pasta_cream_mushroom", name: "פסטה שמנת פטריות", price: 54 },
        { id: "pasta_tomato", name: "פסטה עגבניות ובזיליקום", price: 48 },
      ],
    },
    {
      name: "סלטים ומנות צד",
      items: [
        { id: "caesar", name: "סלט קיסר", price: 46 },
        { id: "greek", name: "סלט יווני", price: 44 },
        { id: "garlic_knots", name: "גרליק נוטס (6)", price: 22 },
        { id: "garlic_bread", name: "לחם שום מוצרלה", price: 24 },
      ],
    },
    {
      name: "שתייה",
      items: [
        { id: "cola", name: "קוקה קולה פחית", price: 10 },
        { id: "cola_zero", name: "קולה זירו פחית", price: 10 },
        { id: "sprite", name: "ספרייט פחית", price: 10 },
        { id: "water", name: "מים מינרליים", price: 8 },
        { id: "cola_15", name: "קולה 1.5 ליטר", price: 16 },
      ],
    },
  ],
};
