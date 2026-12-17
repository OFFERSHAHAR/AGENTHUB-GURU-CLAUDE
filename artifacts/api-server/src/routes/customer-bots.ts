/**
 * Telegram agent arsenal — customer-facing bots per business.
 *
 * Protected (admin):  /customer-bots/*, /restaurant-orders/*
 * Public (Telegram):  POST /tg-bot/:id/webhook  (verified by secret-token header)
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { randomBytes, timingSafeEqual } from "crypto";
import { and, desc, eq, gte } from "drizzle-orm";
import {
  db, customerBotsTable, customerBotSessionsTable, restaurantOrdersTable, type CustomerBot,
} from "@workspace/db";
import { logger } from "../lib/logger";
import { verifyTelegramInitData } from "../lib/telegram-init-data";
import NONA_ORDER_HTML from "../miniapp/nona-order.html";
import { AGENT_TEMPLATES, DEFAULT_MENU, NONA_BUSINESS_INFO, getTemplate } from "../services/agent-catalog";
import {
  EMPTY_CARD, CUSTOMER_STATUS_MESSAGES, STATUS_LABELS, cardIsComplete, createOrder, escapeHtml,
  formatCardHtml, formatLiveCardHtml, formatHandoffHtml, formatTicketHtml, normalizePhone, orderToCard, parseMenu, priceCard,
  nextStep, runGenericTurn, runRestaurantTurn, toRaw, trimHistory, type HistoryMsg, type PricedCard,
} from "../services/customer-agents";

const router: IRouter = Router();

// ─── Telegram API ────────────────────────────────────────────────────────────

async function tg<T = unknown>(token: string, method: string, body: Record<string, unknown>): Promise<T> {
  if (process.env.NODE_ENV === "test") return {} as T;
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!data.ok) throw new Error(`telegram ${method}: ${data.description ?? res.status}`);
  return data.result as T;
}

async function send(token: string, chatId: string | number, text: string, extra: Record<string, unknown> = {}) {
  return tg<{ message_id: number }>(token, "sendMessage", {
    chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra,
  });
}

function publicBaseUrl(req?: Request): string | null {
  const env = process.env.RENDER_EXTERNAL_URL || process.env.APP_BASE_URL;
  if (env) return env.replace(/\/$/, "");
  if (req) return `${req.protocol}://${req.get("host")}`;
  return null;
}

async function registerWebhook(bot: CustomerBot, req?: Request): Promise<string> {
  const base = publicBaseUrl(req);
  if (!base) throw new Error("no public URL (set APP_BASE_URL)");
  const url = `${base}/api/tg-bot/${bot.id}/webhook`;
  await tg(bot.botToken, "setWebhook", {
    url, secret_token: bot.webhookSecret, allowed_updates: ["message", "callback_query"], drop_pending_updates: true,
  });
  if (bot.kind === "restaurant_orders") {
    await tg(bot.botToken, "setChatMenuButton", {
      menu_button: { type: "web_app", text: "🍕 תפריט", web_app: { url: `${base}/api/tg-bot/${bot.id}/app` } },
    }).catch((err) => logger.warn({ err }, "[customer-bots] setChatMenuButton failed"));
  }
  await tg(bot.botToken, "setMyCommands", {
    commands: [
      { command: "start", description: "התחלה" },
      { command: "reset", description: "התחלה מחדש" },
    ],
  }).catch(() => {});
  return url;
}

function miniAppUrl(bot: CustomerBot): string | null {
  const base = publicBaseUrl();
  return base ? `${base}/api/tg-bot/${bot.id}/app` : null;
}

function publicBot(b: CustomerBot) {
  const { botToken, webhookSecret, ...rest } = b;
  return { ...rest, tokenHint: `…${botToken.slice(-4)}`, hasTicketChat: Boolean(b.ownerChatId) };
}

async function setBotError(id: number, msg: string | null) {
  await db.update(customerBotsTable).set({ lastError: msg }).where(eq(customerBotsTable.id, id)).catch(() => {});
}

// ─── Sessions ────────────────────────────────────────────────────────────────

interface SessionState {
  card?: PricedCard;
  captured?: Record<string, string>;
  confirmNonce?: string | null;
  cardMessageId?: number | null;
  cardHash?: string | null;
  profile?: { name?: string | null; phone?: string | null; address?: string | null };
  handedOff?: boolean;
}

async function loadSession(botId: number, chatId: string) {
  const [s] = await db.select().from(customerBotSessionsTable)
    .where(and(eq(customerBotSessionsTable.botId, botId), eq(customerBotSessionsTable.chatId, chatId)));
  return {
    history: s ? (JSON.parse(s.history) as HistoryMsg[]) : [],
    state: s ? (JSON.parse(s.state) as SessionState) : ({} as SessionState),
  };
}

async function saveSession(botId: number, chatId: string, history: HistoryMsg[], state: SessionState, customerName?: string | null) {
  const values = {
    botId, chatId, history: JSON.stringify(trimHistory(history)), state: JSON.stringify(state),
    customerName: customerName ?? null, updatedAt: new Date(),
  };
  await db.insert(customerBotSessionsTable).values(values).onConflictDoUpdate({
    target: [customerBotSessionsTable.botId, customerBotSessionsTable.chatId],
    set: { history: values.history, state: values.state, updatedAt: values.updatedAt, ...(customerName ? { customerName } : {}) },
  });
}

// ─── Kitchen ticket helpers ──────────────────────────────────────────────────

function ticketKeyboard(orderId: number, fulfillment: string) {
  return {
    inline_keyboard: [
      [{ text: "👨‍🍳 בהכנה", callback_data: `st:${orderId}:preparing` }, { text: "✅ מוכנה", callback_data: `st:${orderId}:ready` }],
      [
        fulfillment === "delivery"
          ? { text: "🛵 יצאה", callback_data: `st:${orderId}:out` }
          : { text: "📦 נאספה", callback_data: `st:${orderId}:done` },
        { text: "❌ ביטול", callback_data: `st:${orderId}:cancelled` },
      ],
    ],
  };
}

async function sendKitchenTicket(bot: CustomerBot, order: typeof restaurantOrdersTable.$inferSelect): Promise<void> {
  if (!bot.ownerChatId) {
    await setBotError(bot.id, "לא חובר צ'אט מטבח — שלחו לבוט /kitchen <קוד> מהקבוצה של הפיצריה");
    return;
  }
  try {
    const msg = await send(bot.botToken, bot.ownerChatId, formatTicketHtml(order.id, orderToCard(order), order.source, order.status, parseMenu(bot.menuJson)), {
      reply_markup: ticketKeyboard(order.id, order.fulfillment),
    });
    await db.update(restaurantOrdersTable).set({ kitchenMessageId: String(msg.message_id) }).where(eq(restaurantOrdersTable.id, order.id));
  } catch (err) {
    logger.error({ err, botId: bot.id }, "[customer-bots] kitchen ticket failed");
    await setBotError(bot.id, `שליחת בון נכשלה: ${String(err)}`);
  }
}

async function applyOrderStatus(orderId: number, status: string): Promise<typeof restaurantOrdersTable.$inferSelect | null> {
  if (!STATUS_LABELS[status]) return null;
  const [order] = await db.update(restaurantOrdersTable).set({ status, updatedAt: new Date() })
    .where(eq(restaurantOrdersTable.id, orderId)).returning();
  if (!order) return null;
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, order.botId));
  if (!bot) return order;
  // Refresh the kitchen ticket.
  if (bot.ownerChatId && order.kitchenMessageId) {
    const final = status === "done" || status === "cancelled";
    await tg(bot.botToken, "editMessageText", {
      chat_id: bot.ownerChatId, message_id: Number(order.kitchenMessageId),
      text: formatTicketHtml(order.id, orderToCard(order), order.source, status, parseMenu(bot.menuJson)), parse_mode: "HTML",
      reply_markup: final ? { inline_keyboard: [] } : ticketKeyboard(order.id, order.fulfillment),
    }).catch(() => {});
  }
  // Tell the customer.
  const msgFn = CUSTOMER_STATUS_MESSAGES[status];
  if (msgFn && order.customerChatId) {
    await send(bot.botToken, order.customerChatId, msgFn(order.id, order.fulfillment === "pickup")).catch(() => {});
  }
  return order;
}

// ─── Telegram webhook ────────────────────────────────────────────────────────

const seenUpdates = new Map<number, number[]>();
function alreadySeen(botId: number, updateId: number): boolean {
  const list = seenUpdates.get(botId) ?? [];
  if (list.includes(updateId)) return true;
  list.push(updateId);
  if (list.length > 200) list.shift();
  seenUpdates.set(botId, list);
  return false;
}

// One message at a time per chat, so fast double-messages don't race the session.
const chatQueues = new Map<string, Promise<void>>();
function enqueue(key: string, job: () => Promise<void>) {
  const prev = chatQueues.get(key) ?? Promise.resolve();
  const next = prev.then(job).catch((err) => logger.error({ err }, "[customer-bots] job failed"));
  chatQueues.set(key, next);
  void next.finally(() => { if (chatQueues.get(key) === next) chatQueues.delete(key); });
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a); const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const PHONE_KEYBOARD = {
  keyboard: [[{ text: "📞 שיתוף מספר הטלפון שלי", request_contact: true }]],
  resize_keyboard: true, one_time_keyboard: true,
};

interface TgUser { id: number; first_name?: string; last_name?: string; username?: string }
interface TgMessage {
  message_id: number;
  chat: { id: number; type: string; title?: string };
  from?: TgUser;
  text?: string;
  contact?: { phone_number: string; user_id?: number };
}
interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage };
}

router.post("/tg-bot/:id/webhook", async (req: Request, res: Response): Promise<void> => {
  const botId = Number(req.params.id);
  const [bot] = Number.isFinite(botId) ? await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, botId)) : [];
  const header = req.get("x-telegram-bot-api-secret-token") ?? "";
  if (!bot || !safeEqual(header, bot.webhookSecret)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  res.json({ ok: true }); // ack fast; Telegram retries slow webhooks
  const update = req.body as TgUpdate;
  if (!bot.active || alreadySeen(bot.id, update.update_id)) return;
  const chatId = String(update.message?.chat.id ?? update.callback_query?.message?.chat.id ?? "");
  if (!chatId) return;
  enqueue(`${bot.id}:${chatId}`, () => handleUpdate(bot, update));
});

async function handleUpdate(bot: CustomerBot, update: TgUpdate): Promise<void> {
  if (update.callback_query) return handleCallback(bot, update.callback_query);
  const msg = update.message;
  if (!msg) return;
  const chatId = String(msg.chat.id);
  const text = (msg.text ?? "").trim();
  const tpl = getTemplate(bot.kind);
  const fromName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || msg.from?.username || "לקוח";

  // Owner binds the ticket chat: "/kitchen CODE" (works in groups too).
  const bind = text.match(/^\/(?:kitchen|admin)(?:@\w+)?\s+(\S+)/i);
  if (bind) {
    if (safeEqual(bind[1], bot.adminCode)) {
      await db.update(customerBotsTable).set({ ownerChatId: chatId, lastError: null }).where(eq(customerBotsTable.id, bot.id));
      await send(bot.botToken, chatId, bot.kind === "restaurant_orders"
        ? "✅ מחובר! מעכשיו כל הזמנה מאושרת תגיע לכאן כבון עם כפתורי סטטוס."
        : "✅ מחובר! פניות ולידים יגיעו לכאן.");
      if (bot.kind === "restaurant_orders") {
        // Deliver open orders that arrived before a ticket chat was bound.
        const since = new Date(Date.now() - 6 * 3600 * 1000);
        const missed = await db.select().from(restaurantOrdersTable)
          .where(and(eq(restaurantOrdersTable.botId, bot.id), eq(restaurantOrdersTable.status, "new"), gte(restaurantOrdersTable.createdAt, since)));
        const bound = { ...bot, ownerChatId: chatId };
        for (const o of missed.filter((x) => !x.kitchenMessageId)) await sendKitchenTicket(bound, o);
      }
    } else {
      await send(bot.botToken, chatId, "קוד שגוי.");
    }
    return;
  }

  // Ticket chat / groups: ignore anything that isn't a bind command.
  if (msg.chat.type !== "private" || chatId === bot.ownerChatId) return;

  await db.update(customerBotsTable).set({ messageCount: bot.messageCount + 1 }).where(eq(customerBotsTable.id, bot.id)).catch(() => {});
  const session = await loadSession(bot.id, chatId);
  const state = session.state;
  let history = session.history;

  if (/^\/(start|reset)/.test(text)) {
    const profile = state.profile;
    await saveSession(bot.id, chatId, [], { profile }, fromName);
    const greet = bot.kind === "restaurant_orders"
      ? `היי${msg.from?.first_name ? ` ${escapeHtml(msg.from.first_name)}` : ""}! כאן ${escapeHtml(bot.businessName)} 🍕\nמה בא לך להזמין היום?${parseMenu(bot.menuJson).deliveryEnabled === false ? "\n(בבוט מזמינים לאיסוף עצמי)" : ""}`
      : `היי! כאן ${escapeHtml(bot.businessName)}. איך אפשר לעזור?`;
    const appUrl = bot.kind === "restaurant_orders" ? miniAppUrl(bot) : null;
    await send(bot.botToken, chatId, greet + (appUrl ? "\n\nאפשר לכתוב לי כאן מה בא לך, או לפתוח את התפריט ולבחור בעצמך 👇" : ""), {
      reply_markup: appUrl
        ? { inline_keyboard: [[{ text: "🍕 פתיחת התפריט", web_app: { url: appUrl } }]] }
        : { remove_keyboard: true },
    });
    return;
  }

  let userText = text;
  let gotContact = false;
  if (msg.contact) {
    const phone = normalizePhone(msg.contact.phone_number) ?? msg.contact.phone_number;
    userText = `המספר שלי: ${phone}`;
    gotContact = true;
  }
  if (!userText) {
    await send(bot.botToken, chatId, "אני מבין רק הודעות טקסט כרגע 🙏 אפשר לכתוב לי?");
    return;
  }

  await tg(bot.botToken, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

  try {
    if (bot.kind === "restaurant_orders") {
      let current = state.card ?? EMPTY_CARD;
      // Pre-fill known customer details on a fresh card.
      if (!current.lines.length && state.profile && !current.customerName) {
        current = priceCard(parseMenu(bot.menuJson), { ...toRaw(current), customerName: state.profile.name, phone: state.profile.phone });
      }
      if (gotContact) {
        current = priceCard(parseMenu(bot.menuJson), { ...toRaw(current), phone: normalizePhone(msg.contact!.phone_number) });
      }
      const turn = await runRestaurantTurn(bot, history, current, userText, msg.from?.first_name ?? null);
      history = [...history, { role: "user", content: userText }, { role: "assistant", content: turn.reply }];
      const nextState: SessionState = { ...state, card: turn.card, confirmNonce: null };

      const needPhoneNow = !turn.readyToConfirm && nextStep(turn.card).key === "phone";
      await send(bot.botToken, chatId, escapeHtml(turn.reply), {
        reply_markup: needPhoneNow ? PHONE_KEYBOARD : gotContact ? { remove_keyboard: true } : undefined,
      });

      // Live visual order card: one card, always right under the latest reply.
      const menu = parseMenu(bot.menuJson);
      const hasContent = turn.card.lines.length > 0 || (turn.card.pending?.length ?? 0) > 0;
      const hash = JSON.stringify([toRaw(turn.card), turn.readyToConfirm]);
      if (hasContent && (hash !== state.cardHash || turn.readyToConfirm)) {
        if (state.cardMessageId) {
          await tg(bot.botToken, "deleteMessage", { chat_id: chatId, message_id: state.cardMessageId }).catch(() => {});
        }
        let markup: Record<string, unknown> | undefined;
        if (turn.readyToConfirm) {
          const nonce = randomBytes(6).toString("hex");
          nextState.confirmNonce = nonce;
          markup = {
            inline_keyboard: [[
              { text: "✅ מאשר/ת — שלחו הזמנה", callback_data: `ok:${nonce}` },
              { text: "✏️ רוצה לשנות", callback_data: "edit" },
            ]],
          };
        }
        const cardMsg = await send(bot.botToken, chatId, formatLiveCardHtml(turn.card, menu, { confirm: turn.readyToConfirm }), markup ? { reply_markup: markup } : {});
        nextState.cardMessageId = cardMsg.message_id;
        nextState.cardHash = hash;
      } else if (!hasContent && state.cardMessageId) {
        await tg(bot.botToken, "deleteMessage", { chat_id: chatId, message_id: state.cardMessageId }).catch(() => {});
        nextState.cardMessageId = null;
        nextState.cardHash = null;
      }
      await saveSession(bot.id, chatId, history, nextState, turn.card.customerName ?? fromName);
      await setBotError(bot.id, null);
      return;
    }

    if (!tpl) throw new Error(`unknown kind ${bot.kind}`);
    const captured = { ...(state.captured ?? {}) };
    if (gotContact) captured.phone = normalizePhone(msg.contact!.phone_number) ?? msg.contact!.phone_number;
    const turn = await runGenericTurn(tpl, bot, history, captured, userText);
    history = [...history, { role: "user", content: userText }, { role: "assistant", content: turn.reply }];
    const wantsPhone = tpl.capture.some((f) => f.key === "phone" && f.required) && !turn.captured.phone && Object.keys(turn.captured).length >= 1;
    await send(bot.botToken, chatId, escapeHtml(turn.reply), {
      reply_markup: wantsPhone ? PHONE_KEYBOARD : gotContact ? { remove_keyboard: true } : undefined,
    });
    if (turn.complete && !state.handedOff) {
      if (bot.ownerChatId) {
        await send(bot.botToken, bot.ownerChatId, formatHandoffHtml(tpl, turn.captured, fromName + (msg.from?.username ? ` (@${msg.from.username})` : "")))
          .catch((err) => setBotError(bot.id, `שליחה לבעל העסק נכשלה: ${String(err)}`));
      } else {
        await setBotError(bot.id, "לא חובר צ'אט בעל עסק — שלחו לבוט /admin <קוד>");
      }
      await saveSession(bot.id, chatId, [], { profile: { name: turn.captured.name, phone: turn.captured.phone } }, fromName);
      return;
    }
    await saveSession(bot.id, chatId, history, { ...state, captured: turn.captured }, fromName);
    await setBotError(bot.id, null);
  } catch (err) {
    logger.error({ err, botId: bot.id }, "[customer-bots] turn failed");
    await setBotError(bot.id, `תקלת מודל: ${String(err).slice(0, 300)}`);
    await send(bot.botToken, chatId, "סליחה, יש לי תקלה רגעית 🙏 אפשר לשלוח שוב בעוד רגע?").catch(() => {});
  }
}

async function handleCallback(bot: CustomerBot, cq: NonNullable<TgUpdate["callback_query"]>): Promise<void> {
  const data = cq.data ?? "";
  const chatId = String(cq.message?.chat.id ?? "");
  const answer = (text?: string) => tg(bot.botToken, "answerCallbackQuery", { callback_query_id: cq.id, text }).catch(() => {});

  // Kitchen status buttons — only from the bound ticket chat.
  const st = data.match(/^st:(\d+):(\w+)$/);
  if (st) {
    if (!bot.ownerChatId || chatId !== bot.ownerChatId) { await answer("אין הרשאה"); return; }
    const [order] = await db.select().from(restaurantOrdersTable).where(eq(restaurantOrdersTable.id, Number(st[1])));
    if (!order || order.botId !== bot.id) { await answer("הזמנה לא נמצאה"); return; }
    await applyOrderStatus(order.id, st[2]);
    await answer(STATUS_LABELS[st[2]] ?? "עודכן");
    return;
  }

  const session = await loadSession(bot.id, chatId);
  if (data === "edit") {
    await answer();
    await saveSession(bot.id, chatId, session.history, { ...session.state, confirmNonce: null });
    await send(bot.botToken, chatId, "בטח! מה תרצה לשנות?");
    return;
  }

  const ok = data.match(/^ok:(\w+)$/);
  if (ok) {
    const card = session.state.card;
    if (!session.state.confirmNonce || session.state.confirmNonce !== ok[1] || !card) {
      await answer("הסיכום הזה כבר לא בתוקף");
      return;
    }
    const fresh = priceCard(parseMenu(bot.menuJson), toRaw(card)); // re-price at submit time
    if (!cardIsComplete(fresh)) {
      await answer("חסרים פרטים");
      await send(bot.botToken, chatId, `רגע, חסר עוד: ${[...fresh.missing, ...fresh.problems].join(", ")}`);
      return;
    }
    // Consume the nonce before anything slow, so a double tap can't double-order.
    await saveSession(bot.id, chatId, session.history, { ...session.state, confirmNonce: null });
    const order = await createOrder(bot.id, fresh, "telegram", chatId);
    await answer("ההזמנה נשלחה!");
    if (cq.message) {
      await tg(bot.botToken, "editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    }
    await send(bot.botToken, chatId,
      `✅ <b>ההזמנה #${order.id} התקבלה!</b>\nסה״כ ${order.total}₪ · ${order.fulfillment === "delivery" ? "משלוח" : "איסוף עצמי"}\nנעדכן אותך כאן בכל שלב. תודה! 🍕`,
      { reply_markup: { remove_keyboard: true } });
    await saveSession(bot.id, chatId, [], {
      profile: { name: fresh.customerName, phone: fresh.phone, address: fresh.address },
    });
    await sendKitchenTicket(bot, order);
    return;
  }
  await answer();
}

// ─── Customer Mini App (inside Telegram) ─────────────────────────────────────

async function miniAppAuth(req: Request, res: Response): Promise<{ bot: CustomerBot; userId: string; user: { first_name?: string; last_name?: string; username?: string } } | null> {
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
  if (!bot || bot.kind !== "restaurant_orders" || !bot.active) { res.status(404).json({ error: "not_found" }); return null; }
  const initData = req.get("x-telegram-init-data") ?? "";
  if (!initData || !verifyTelegramInitData(initData, bot.botToken)) {
    res.status(401).json({ error: "יש לפתוח את התפריט מתוך הבוט בטלגרם" });
    return null;
  }
  try {
    const user = JSON.parse(new URLSearchParams(initData).get("user") ?? "{}") as { id?: number; first_name?: string; last_name?: string; username?: string };
    if (!user.id) throw new Error("no user");
    return { bot, userId: String(user.id), user };
  } catch {
    res.status(401).json({ error: "unauthorized" });
    return null;
  }
}

router.get("/tg-bot/:id/app", (_req, res) => {
  // Telegram Web shows Mini Apps in an iframe — allow framing for this page only.
  res.removeHeader("X-Frame-Options");
  res.setHeader("Content-Security-Policy", "frame-ancestors https://web.telegram.org https://*.telegram.org");
  res.setHeader("Cache-Control", "no-cache");
  res.type("html").send(NONA_ORDER_HTML);
});

router.get("/tg-bot/:id/app-data", async (req, res): Promise<void> => {
  // Without Telegram initData (e.g. a browser preview) the menu is still shown, read-only.
  if (!req.get("x-telegram-init-data")) {
    const [pub] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
    if (!pub || pub.kind !== "restaurant_orders" || !pub.active) { res.status(404).json({ error: "not_found" }); return; }
    res.json({ businessName: pub.businessName, menu: parseMenu(pub.menuJson), card: null, profile: null });
    return;
  }
  const auth = await miniAppAuth(req, res);
  if (!auth) return;
  const { bot, userId } = auth;
  const session = await loadSession(bot.id, userId); // private chat id === user id
  res.json({
    businessName: bot.businessName,
    menu: parseMenu(bot.menuJson),
    card: session.state.card ? { ...toRaw(session.state.card), customerName: session.state.card.customerName, phone: session.state.card.phone } : null,
    profile: session.state.profile ?? null,
  });
});

router.post("/tg-bot/:id/app-order", async (req, res): Promise<void> => {
  const auth = await miniAppAuth(req, res);
  if (!auth) return;
  const { bot, userId, user } = auth;
  const menu = parseMenu(bot.menuJson);
  const raw = (req.body?.card ?? {}) as Parameters<typeof priceCard>[1];
  const card = priceCard(menu, { ...raw, itemsDone: true, fulfillment: menu.deliveryEnabled === false ? "pickup" : raw.fulfillment });
  if (!cardIsComplete(card)) {
    res.status(400).json({ error: [...card.missing, ...card.problems].join(", ") });
    return;
  }
  const order = await createOrder(bot.id, card, "telegram", userId);
  const session = await loadSession(bot.id, userId);
  if (session.state.cardMessageId) {
    await tg(bot.botToken, "deleteMessage", { chat_id: userId, message_id: session.state.cardMessageId }).catch(() => {});
  }
  await saveSession(bot.id, userId, [], { profile: { name: card.customerName, phone: card.phone } },
    [user.first_name, user.last_name].filter(Boolean).join(" ") || null);
  await send(bot.botToken, userId,
    formatLiveCardHtml(card, menu).replace("🧾 <b>ההזמנה שלך</b>", `✅ <b>ההזמנה #${order.id} התקבלה!</b>`) +
      "\n\nנעדכן אותך כאן כשהיא מוכנה לאיסוף 🍕").catch(() => {});
  await sendKitchenTicket(bot, order);
  res.status(201).json({ id: order.id, total: order.total });
});

// ─── Admin API ───────────────────────────────────────────────────────────────

router.get("/customer-bots/templates", (_req, res) => {
  res.json({ templates: AGENT_TEMPLATES, defaultMenu: DEFAULT_MENU });
});

router.get("/customer-bots", async (_req, res): Promise<void> => {
  const bots = await db.select().from(customerBotsTable).orderBy(desc(customerBotsTable.createdAt));
  res.json(bots.map(publicBot));
});

router.post("/customer-bots", async (req, res): Promise<void> => {
  const b = req.body ?? {};
  const kind = String(b.kind ?? "");
  const botToken = String(b.botToken ?? "").trim();
  if (!getTemplate(kind)) { res.status(400).json({ error: "סוג סוכן לא מוכר" }); return; }
  if (!/^\d+:[\w-]{30,}$/.test(botToken)) { res.status(400).json({ error: "טוקן בוט לא תקין (מ-@BotFather)" }); return; }
  if (!String(b.businessName ?? "").trim()) { res.status(400).json({ error: "חסר שם עסק" }); return; }
  if (b.menuJson) {
    try { JSON.parse(b.menuJson); } catch { res.status(400).json({ error: "התפריט אינו JSON תקין" }); return; }
  }
  let me: { username?: string };
  try {
    me = await tg<{ username?: string }>(botToken, "getMe", {});
  } catch {
    res.status(400).json({ error: "טלגרם דחה את הטוקן — בדקו שהעתקתם אותו במלואו" });
    return;
  }
  const [bot] = await db.insert(customerBotsTable).values({
    name: String(b.name ?? "").trim() || `${b.businessName} — ${getTemplate(kind)!.name}`,
    kind, businessName: String(b.businessName).trim(), businessInfo: String(b.businessInfo ?? ""),
    menuJson: kind === "restaurant_orders" ? (b.menuJson || JSON.stringify(DEFAULT_MENU)) : null,
    botToken, botUsername: me.username ?? null,
    webhookSecret: randomBytes(24).toString("hex"),
    adminCode: randomBytes(4).toString("hex"),
  }).returning();
  try {
    const url = await registerWebhook(bot, req);
    res.status(201).json({ ...publicBot(bot), adminCode: bot.adminCode, webhookUrl: url });
  } catch (err) {
    await setBotError(bot.id, String(err));
    res.status(201).json({ ...publicBot(bot), adminCode: bot.adminCode, webhookError: String(err) });
  }
});

router.patch("/customer-bots/:id", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  const b = req.body ?? {};
  const set: Partial<typeof customerBotsTable.$inferInsert> = {};
  if (typeof b.name === "string") set.name = b.name.trim();
  if (typeof b.businessName === "string") set.businessName = b.businessName.trim();
  if (typeof b.businessInfo === "string") set.businessInfo = b.businessInfo;
  if (typeof b.active === "boolean") set.active = b.active;
  if (typeof b.menuJson === "string") {
    try {
      const m = JSON.parse(b.menuJson);
      if (!Array.isArray(m.categories)) throw new Error();
    } catch { res.status(400).json({ error: "התפריט אינו JSON תקין (חייב categories)" }); return; }
    set.menuJson = b.menuJson;
  }
  if (typeof b.botToken === "string" && b.botToken.trim()) {
    const token = b.botToken.trim();
    try {
      const me = await tg<{ username?: string }>(token, "getMe", {});
      set.botToken = token;
      set.botUsername = me.username ?? null;
    } catch {
      res.status(400).json({ error: "טלגרם דחה את הטוקן החדש" });
      return;
    }
  }
  const [bot] = await db.update(customerBotsTable).set(set).where(eq(customerBotsTable.id, id)).returning();
  if (!bot) { res.status(404).json({ error: "not_found" }); return; }
  if (set.botToken) {
    try { await registerWebhook(bot, req); } catch (err) { await setBotError(bot.id, String(err)); }
  }
  res.json({ ...publicBot(bot), adminCode: bot.adminCode });
});

router.get("/customer-bots/:id", async (req, res): Promise<void> => {
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
  if (!bot) { res.status(404).json({ error: "not_found" }); return; }
  res.json({ ...publicBot(bot), adminCode: bot.adminCode, menuJson: bot.menuJson });
});

router.post("/customer-bots/:id/reconnect", async (req, res): Promise<void> => {
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
  if (!bot) { res.status(404).json({ error: "not_found" }); return; }
  try {
    const url = await registerWebhook(bot, req);
    const info = await tg<{ pending_update_count?: number; last_error_message?: string }>(bot.botToken, "getWebhookInfo", {});
    await setBotError(bot.id, null);
    res.json({ ok: true, webhookUrl: url, info });
  } catch (err) {
    await setBotError(bot.id, String(err));
    res.status(502).json({ error: String(err) });
  }
});

router.post("/customer-bots/:id/test-ticket", async (req, res): Promise<void> => {
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
  if (!bot) { res.status(404).json({ error: "not_found" }); return; }
  if (!bot.ownerChatId) { res.status(400).json({ error: `עוד לא חובר צ'אט. שלחו לבוט: /kitchen ${bot.adminCode}` }); return; }
  try {
    await send(bot.botToken, bot.ownerChatId, "🧪 בדיקת חיבור מ-Agent Hub — אם רואים את זה, הבונים יגיעו לכאן.");
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: String(err) });
  }
});

router.delete("/customer-bots/:id", async (req, res): Promise<void> => {
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
  if (!bot) { res.status(404).json({ error: "not_found" }); return; }
  await tg(bot.botToken, "deleteWebhook", {}).catch(() => {});
  await db.delete(customerBotSessionsTable).where(eq(customerBotSessionsTable.botId, bot.id));
  await db.delete(customerBotsTable).where(eq(customerBotsTable.id, bot.id));
  res.json({ ok: true });
});

// Web order desk / simulator — same engine, state held by the browser.
router.post("/customer-bots/:id/web-chat", async (req, res): Promise<void> => {
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
  if (!bot) { res.status(404).json({ error: "not_found" }); return; }
  const text = String(req.body?.text ?? "").trim().slice(0, 1000);
  const history = (Array.isArray(req.body?.history) ? req.body.history : []) as HistoryMsg[];
  if (!text) { res.status(400).json({ error: "empty" }); return; }
  try {
    if (bot.kind === "restaurant_orders") {
      const menu = parseMenu(bot.menuJson);
      const current = req.body?.card ? priceCard(menu, toRaw(req.body.card as PricedCard)) : EMPTY_CARD;
      const turn = await runRestaurantTurn(bot, history, current, text);
      res.json({ reply: turn.reply, card: turn.card, readyToConfirm: turn.readyToConfirm, model: turn.model });
      return;
    }
    const tpl = getTemplate(bot.kind)!;
    const turn = await runGenericTurn(tpl, bot, history, (req.body?.captured ?? {}) as Record<string, string>, text);
    res.json({ reply: turn.reply, captured: turn.captured, complete: turn.complete, model: turn.model });
  } catch (err) {
    res.status(502).json({ error: String(err) });
  }
});

router.post("/customer-bots/:id/web-order", async (req, res): Promise<void> => {
  const [bot] = await db.select().from(customerBotsTable).where(eq(customerBotsTable.id, Number(req.params.id)));
  if (!bot || bot.kind !== "restaurant_orders") { res.status(404).json({ error: "not_found" }); return; }
  const card = priceCard(parseMenu(bot.menuJson), toRaw(req.body?.card as PricedCard));
  if (!cardIsComplete(card)) { res.status(400).json({ error: [...card.missing, ...card.problems].join(", ") }); return; }
  const order = await createOrder(bot.id, card, "web", null);
  await sendKitchenTicket(bot, order);
  res.status(201).json(order);
});

router.get("/restaurant-orders", async (req, res): Promise<void> => {
  const botId = Number(req.query.botId);
  const since = new Date(Date.now() - 36 * 3600 * 1000);
  const where = Number.isFinite(botId) && botId > 0
    ? and(eq(restaurantOrdersTable.botId, botId), gte(restaurantOrdersTable.createdAt, since))
    : gte(restaurantOrdersTable.createdAt, since);
  const orders = await db.select().from(restaurantOrdersTable).where(where).orderBy(desc(restaurantOrdersTable.createdAt)).limit(200);
  res.json(orders.map((o) => ({ ...o, items: JSON.parse(o.items) })));
});

router.patch("/restaurant-orders/:id", async (req, res): Promise<void> => {
  const order = await applyOrderStatus(Number(req.params.id), String(req.body?.status ?? ""));
  if (!order) { res.status(400).json({ error: "bad status or order" }); return; }
  res.json({ ...order, items: JSON.parse(order.items) });
});

/**
 * One-time bootstrap from env (no UI login needed):
 *   BOOTSTRAP_RESTAURANT_BOT_TOKEN — creates the NoNa order bot if no bot uses this token yet
 *   BOOTSTRAP_RESTAURANT_ADMIN_CODE — the /kitchen code for that bot
 */
export async function bootstrapBotsFromEnv(): Promise<void> {
  const token = process.env.BOOTSTRAP_RESTAURANT_BOT_TOKEN?.trim();
  if (!token) return;
  try {
    const existing = await db.select().from(customerBotsTable).where(eq(customerBotsTable.botToken, token));
    if (existing.length) {
      if (process.env.BOOTSTRAP_RESTAURANT_SYNC === "1") {
        // Keep the demo bot's menu + business info in step with the code (overwrites UI edits).
        await db.update(customerBotsTable)
          .set({ menuJson: JSON.stringify(DEFAULT_MENU), businessInfo: NONA_BUSINESS_INFO })
          .where(eq(customerBotsTable.id, existing[0].id));
        logger.info({ botId: existing[0].id }, "[customer-bots] bootstrap bot menu/info synced from code");
      }
      await registerWebhook(existing[0]);
      logger.info({ botId: existing[0].id }, "[customer-bots] bootstrap bot exists, webhook refreshed");
      return;
    }
    const me = await tg<{ username?: string }>(token, "getMe", {});
    const [bot] = await db.insert(customerBotsTable).values({
      name: "NoNa — בוט הזמנות (בדיקה)",
      kind: "restaurant_orders",
      businessName: "NoNa פיצה ניו יורק",
      businessInfo: NONA_BUSINESS_INFO,
      menuJson: JSON.stringify(DEFAULT_MENU),
      botToken: token,
      botUsername: me.username ?? null,
      webhookSecret: randomBytes(24).toString("hex"),
      adminCode: process.env.BOOTSTRAP_RESTAURANT_ADMIN_CODE?.trim() || randomBytes(4).toString("hex"),
    }).returning();
    const url = await registerWebhook(bot);
    logger.info({ botId: bot.id, username: bot.botUsername, url }, "[customer-bots] bootstrap bot created");
  } catch (err) {
    logger.error({ err }, "[customer-bots] bootstrap failed");
  }
}

export default router;
