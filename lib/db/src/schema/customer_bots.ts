import { pgTable, text, serial, integer, timestamp, boolean, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Customer-facing Telegram bots ("Telegram agent arsenal").
 * Each row is one business's own bot (token from @BotFather) running one agent
 * template (restaurant orders, support, booking, leads, reviews, onboarding).
 */
export const customerBotsTable = pgTable("customer_bots", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),                 // display name, e.g. "NoNa — הזמנות"
  kind: text("kind").notNull(),                 // template key, see agent-catalog.ts
  businessName: text("business_name").notNull(),
  businessInfo: text("business_info").notNull().default(""), // hours, address, policies, FAQ
  menuJson: text("menu_json"),                  // restaurant_orders only
  botToken: text("bot_token").notNull(),
  botUsername: text("bot_username"),
  webhookSecret: text("webhook_secret").notNull(),
  adminCode: text("admin_code").notNull(),      // owner sends "/kitchen CODE" to bind the ticket chat
  ownerChatId: text("owner_chat_id"),           // where tickets / leads are sent
  active: boolean("active").notNull().default(true),
  messageCount: integer("message_count").notNull().default(0),
  lastError: text("last_error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** Per-customer conversation state for a bot (history + current order card). */
export const customerBotSessionsTable = pgTable(
  "customer_bot_sessions",
  {
    id: serial("id").primaryKey(),
    botId: integer("bot_id").notNull(),
    chatId: text("chat_id").notNull(),
    customerName: text("customer_name"),
    history: text("history").notNull().default("[]"),
    state: text("state").notNull().default("{}"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("customer_bot_sessions_bot_chat").on(t.botId, t.chatId)],
);

/** Orders created by restaurant bots (Telegram) or the web order desk. */
export const restaurantOrdersTable = pgTable("restaurant_orders", {
  id: serial("id").primaryKey(),
  botId: integer("bot_id").notNull(),
  source: text("source").notNull().default("telegram"), // telegram | web
  customerChatId: text("customer_chat_id"),
  customerName: text("customer_name").notNull(),
  phone: text("phone").notNull(),
  fulfillment: text("fulfillment").notNull(),           // delivery | pickup
  address: text("address"),
  items: text("items").notNull(),                       // JSON priced lines
  notes: text("notes"),
  paymentMethod: text("payment_method"),
  subtotal: integer("subtotal").notNull(),
  deliveryFee: integer("delivery_fee").notNull().default(0),
  total: integer("total").notNull(),
  status: text("status").notNull().default("new"),      // new | preparing | ready | out | done | cancelled
  kitchenMessageId: text("kitchen_message_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type CustomerBot = typeof customerBotsTable.$inferSelect;
export type RestaurantOrder = typeof restaurantOrdersTable.$inferSelect;
