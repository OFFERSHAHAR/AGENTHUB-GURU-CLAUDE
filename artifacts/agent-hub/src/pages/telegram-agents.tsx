import { useEffect, useState } from "react";
import { Link } from "wouter";
import {
  Send, Plus, RefreshCw, Trash2, CheckCircle2, AlertTriangle, Power, ExternalLink, Copy, Pencil, X, ChefHat,
} from "lucide-react";

const API_BASE = (import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "") + "/api";

interface Template {
  kind: string;
  name: string;
  emoji: string;
  description: string;
  capabilities: string[];
}

interface Bot {
  id: number;
  name: string;
  kind: string;
  businessName: string;
  businessInfo: string;
  botUsername: string | null;
  adminCode?: string;
  ownerChatId: string | null;
  hasTicketChat: boolean;
  active: boolean;
  messageCount: number;
  lastError: string | null;
  tokenHint: string;
  menuJson?: string | null;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

const NONA_INFO = `שם: NoNa — New York Style Pizza, אילת
מיקום: מתחם שבעת הכוכבים, אילת (ניווט בוויז: https://waze.com/ul/hsv2b5kk60)
כשרות: כשר למהדרין
שעות: א'-ה' 12:00-24:00 | מוצ"ש 19:00-24:00
ישיבה: 350 מקומות, אין צורך בהזמנת מקום
פיצות: מגש ניו יורקי, בצק דק עם שוליים פריכים
משלוחים: דרך וולט או אפליקציית בא לי בקליק. בבוט מזמינים לאיסוף עצמי בלבד
תשלום: במקום, בעת האיסוף
אינסטגרם: instagram.com/nona_eilat
טלפון: (למלא)`;

export default function TelegramAgentsPage() {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [defaultMenu, setDefaultMenu] = useState<unknown>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<null | { kind: string; businessName: string; businessInfo: string; botToken: string; menuJson: string; name: string }>(null);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<Bot | null>(null);
  const [editing, setEditing] = useState<Bot | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      const [t, b] = await Promise.all([
        api<{ templates: Template[]; defaultMenu: unknown }>("/customer-bots/templates"),
        api<Bot[]>("/customer-bots"),
      ]);
      setTemplates(t.templates);
      setDefaultMenu(t.defaultMenu);
      setBots(b);
      setError(null);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void load(); }, []);

  function flash(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  }

  function startCreate(t: Template) {
    const isNona = t.kind === "restaurant_orders";
    setForm({
      kind: t.kind,
      name: isNona ? "NoNa — בוט הזמנות" : "",
      businessName: isNona ? "NoNa פיצה ניו יורק" : "",
      businessInfo: isNona ? NONA_INFO : "",
      botToken: "",
      menuJson: isNona ? JSON.stringify(defaultMenu, null, 2) : "",
    });
    setCreated(null);
  }

  async function submit() {
    if (!form) return;
    setSaving(true);
    try {
      const bot = await api<Bot & { webhookError?: string }>("/customer-bots", { method: "POST", body: JSON.stringify(form) });
      setCreated(bot);
      setForm(null);
      if (bot.webhookError) flash(`הבוט נשמר אבל חיבור ה-webhook נכשל: ${bot.webhookError}`);
      await load();
    } catch (e) {
      flash(String(e instanceof Error ? e.message : e));
    } finally {
      setSaving(false);
    }
  }

  async function action(bot: Bot, kind: "reconnect" | "test" | "toggle" | "delete") {
    try {
      if (kind === "reconnect") { await api(`/customer-bots/${bot.id}/reconnect`, { method: "POST" }); flash("ה-webhook חובר מחדש"); }
      if (kind === "test") { await api(`/customer-bots/${bot.id}/test-ticket`, { method: "POST" }); flash("נשלחה הודעת בדיקה לצ'אט הבונים"); }
      if (kind === "toggle") await api(`/customer-bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ active: !bot.active }) });
      if (kind === "delete") {
        if (!confirm(`למחוק את "${bot.name}"? הבוט יפסיק לענות.`)) return;
        await api(`/customer-bots/${bot.id}`, { method: "DELETE" });
      }
      await load();
    } catch (e) {
      flash(String(e instanceof Error ? e.message : e));
    }
  }

  async function openEdit(bot: Bot) {
    try {
      setEditing(await api<Bot>(`/customer-bots/${bot.id}`));
    } catch (e) {
      flash(String(e instanceof Error ? e.message : e));
    }
  }

  async function saveEdit() {
    if (!editing) return;
    try {
      await api(`/customer-bots/${editing.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: editing.name, businessName: editing.businessName, businessInfo: editing.businessInfo,
          ...(editing.kind === "restaurant_orders" && editing.menuJson ? { menuJson: editing.menuJson } : {}),
          ...((editing as Bot & { newToken?: string }).newToken ? { botToken: (editing as Bot & { newToken?: string }).newToken } : {}),
        }),
      });
      setEditing(null);
      flash("נשמר — הבוט משתמש במידע החדש מההודעה הבאה");
      await load();
    } catch (e) {
      flash(String(e instanceof Error ? e.message : e));
    }
  }

  const tplOf = (kind: string) => templates.find((t) => t.kind === kind);

  return (
    <div dir="rtl" className="p-6 max-w-6xl mx-auto space-y-8">
      <header className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2"><Send className="w-6 h-6 text-sky-500" /> ארסנל סוכני טלגרם</h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            כל לקוח עסקי מקבל בוט טלגרם משלו (טוקן מ-@BotFather) שרץ על אחד הסוכנים. התשובות מבוססות רק על מידע העסק,
            והפניות, הלידים או הבונים נשלחים לצ'אט של בעל העסק.
          </p>
        </div>
        <div className="flex gap-2">
          <Link href="/pizzeria" className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-orange-500 text-white text-sm font-semibold hover:bg-orange-600">
            <ChefHat className="w-4 h-4" /> עמדת הזמנות ומטבח
          </Link>
          <button onClick={load} className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border text-sm hover:bg-slate-50">
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} /> רענון
          </button>
        </div>
      </header>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          לא הצלחתי לטעון ({error}). אם השרת עוד לא עלה עם הגרסה החדשה — זה יסתדר אחרי הפריסה.
        </div>
      )}

      {/* Templates */}
      <section>
        <h2 className="text-sm font-bold text-muted-foreground mb-3">סוכנים זמינים</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {templates.map((t) => (
            <div key={t.kind} className={`rounded-2xl border p-5 bg-white flex flex-col gap-3 ${t.kind === "restaurant_orders" ? "ring-2 ring-orange-300" : ""}`}>
              <div className="flex items-center gap-2">
                <span className="text-2xl">{t.emoji}</span>
                <h3 className="font-bold text-[15px]">{t.name}</h3>
              </div>
              <p className="text-[13px] text-muted-foreground leading-relaxed flex-1">{t.description}</p>
              <div className="flex flex-wrap gap-1">
                {t.capabilities.map((c) => <span key={c} className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-600" dir="ltr">{c}</span>)}
              </div>
              <button onClick={() => startCreate(t)} className="mt-1 inline-flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-700">
                <Plus className="w-4 h-4" /> חבר בוט ללקוח
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Create form */}
      {form && (
        <section className="rounded-2xl border bg-white p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-bold text-lg">{tplOf(form.kind)?.emoji} בוט חדש: {tplOf(form.kind)?.name}</h2>
            <button onClick={() => setForm(null)}><X className="w-5 h-5" /></button>
          </div>
          <ol className="text-[13px] text-muted-foreground list-decimal pr-5 space-y-1">
            <li>בטלגרם: פותחים את <b>@BotFather</b>, שולחים <code>/newbot</code>, בוחרים שם ומעתיקים את הטוקן.</li>
            <li>מדביקים כאן, ממלאים את מידע העסק ושומרים. הבוט מתחבר אוטומטית.</li>
            <li>בצ'אט או בקבוצה של הצוות שולחים לבוט את פקודת החיבור שתוצג (כך יודעים לאן לשלוח בונים ופניות).</li>
          </ol>
          <div className="grid gap-4 md:grid-cols-2">
            <label className="space-y-1 text-sm">שם הבוט בממשק
              <input className="w-full rounded-lg border px-3 py-2" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label className="space-y-1 text-sm">שם העסק (כפי שהבוט יציג)
              <input className="w-full rounded-lg border px-3 py-2" value={form.businessName} onChange={(e) => setForm({ ...form, businessName: e.target.value })} />
            </label>
            <label className="space-y-1 text-sm md:col-span-2">טוקן בוט מ-BotFather
              <input dir="ltr" className="w-full rounded-lg border px-3 py-2 font-mono text-xs" placeholder="123456789:AA..." value={form.botToken} onChange={(e) => setForm({ ...form, botToken: e.target.value })} />
            </label>
            <label className="space-y-1 text-sm md:col-span-2">מידע העסק (שעות, כתובת, מדיניות, שאלות נפוצות). הבוט עונה רק מתוך המידע הזה.
              <textarea rows={7} className="w-full rounded-lg border px-3 py-2 text-[13px]" value={form.businessInfo} onChange={(e) => setForm({ ...form, businessInfo: e.target.value })} />
            </label>
            {form.kind === "restaurant_orders" && (
              <label className="space-y-1 text-sm md:col-span-2">
                תפריט (JSON). <span className="text-orange-600 font-semibold">זה תפריט לדוגמה: צריך להחליף בתפריט ובמחירים האמיתיים.</span>
                <textarea dir="ltr" rows={12} className="w-full rounded-lg border px-3 py-2 font-mono text-[11px]" value={form.menuJson} onChange={(e) => setForm({ ...form, menuJson: e.target.value })} />
              </label>
            )}
          </div>
          <button disabled={saving || !form.botToken || !form.businessName} onClick={submit}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-sky-600 text-white font-semibold disabled:opacity-50">
            {saving ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} שמור וחבר לטלגרם
          </button>
        </section>
      )}

      {created && (
        <section className="rounded-2xl border-2 border-emerald-300 bg-emerald-50 p-5 space-y-2">
          <h3 className="font-bold flex items-center gap-2"><CheckCircle2 className="w-5 h-5 text-emerald-600" /> הבוט {created.botUsername ? `@${created.botUsername}` : ""} מחובר</h3>
          <p className="text-sm">צעד אחרון: מהצ'אט או מהקבוצה של {created.kind === "restaurant_orders" ? "המטבח (שם יגיעו הבונים)" : "בעל העסק"} שולחים לבוט:</p>
          <CopyLine text={`/kitchen ${created.adminCode}`} onCopy={() => flash("הועתק")} />
          <p className="text-xs text-muted-foreground">בקבוצה: קודם מוסיפים את הבוט לקבוצה, ואז שולחים את הפקודה.</p>
        </section>
      )}

      {/* Bots */}
      <section>
        <h2 className="text-sm font-bold text-muted-foreground mb-3">בוטים פעילים ({bots.length})</h2>
        {!bots.length && !loading && <p className="text-sm text-muted-foreground">עוד אין בוטים. בחרו סוכן למעלה וחברו את הראשון (למשל NoNa).</p>}
        <div className="space-y-3">
          {bots.map((b) => {
            const t = tplOf(b.kind);
            return (
              <div key={b.id} className="rounded-2xl border bg-white p-4 flex flex-wrap items-center gap-4">
                <span className="text-2xl">{t?.emoji ?? "🤖"}</span>
                <div className="flex-1 min-w-[220px]">
                  <div className="font-bold">{b.name}</div>
                  <div className="text-xs text-muted-foreground flex flex-wrap gap-3 mt-0.5">
                    {b.botUsername && (
                      <a className="inline-flex items-center gap-1 text-sky-600" href={`https://t.me/${b.botUsername}`} target="_blank" rel="noreferrer">
                        @{b.botUsername} <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    <span>{t?.name}</span>
                    <span>{b.messageCount} הודעות</span>
                  </div>
                  {!b.hasTicketChat && b.adminCode && (
                    <div className="mt-2 text-xs text-amber-700 flex items-center gap-2 flex-wrap">
                      <AlertTriangle className="w-3.5 h-3.5" /> עוד לא חובר צ'אט לבונים. שלחו לבוט:
                      <CopyLine text={`/kitchen ${b.adminCode}`} onCopy={() => flash("הועתק")} small />
                    </div>
                  )}
                  {b.lastError && <div className="mt-1 text-xs text-red-600">⚠️ {b.lastError}</div>}
                </div>
                <span className={`text-xs font-bold px-2 py-1 rounded-full ${b.active ? "bg-emerald-100 text-emerald-700" : "bg-slate-100 text-slate-500"}`}>
                  {b.active ? "פעיל" : "מושהה"}
                </span>
                <div className="flex gap-1">
                  <IconBtn title="עריכת מידע / תפריט" onClick={() => openEdit(b)}><Pencil className="w-4 h-4" /></IconBtn>
                  <IconBtn title="בדיקת שליחה לצ'אט הבונים" onClick={() => action(b, "test")}><Send className="w-4 h-4" /></IconBtn>
                  <IconBtn title="חיבור webhook מחדש" onClick={() => action(b, "reconnect")}><RefreshCw className="w-4 h-4" /></IconBtn>
                  <IconBtn title={b.active ? "השהיה" : "הפעלה"} onClick={() => action(b, "toggle")}><Power className="w-4 h-4" /></IconBtn>
                  <IconBtn title="מחיקה" onClick={() => action(b, "delete")}><Trash2 className="w-4 h-4 text-red-500" /></IconBtn>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {editing && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setEditing(null)}>
          <div dir="rtl" className="bg-white rounded-2xl p-6 w-full max-w-3xl max-h-[90vh] overflow-y-auto space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-lg">עריכת {editing.name}</h3>
              <button onClick={() => setEditing(null)}><X className="w-5 h-5" /></button>
            </div>
            <label className="block text-sm space-y-1">שם העסק
              <input className="w-full rounded-lg border px-3 py-2" value={editing.businessName} onChange={(e) => setEditing({ ...editing, businessName: e.target.value })} />
            </label>
            <label className="block text-sm space-y-1">מידע העסק
              <textarea rows={8} className="w-full rounded-lg border px-3 py-2 text-[13px]" value={editing.businessInfo} onChange={(e) => setEditing({ ...editing, businessInfo: e.target.value })} />
            </label>
            <label className="block text-sm space-y-1">החלפת טוקן (למשל אחרי העברת הבוט לחשבון של העסק) — להשאיר ריק אם לא משתנה
              <input dir="ltr" className="w-full rounded-lg border px-3 py-2 font-mono text-xs" placeholder="123456789:AA..."
                value={(editing as Bot & { newToken?: string }).newToken ?? ""} onChange={(e) => setEditing({ ...editing, newToken: e.target.value } as Bot)} />
            </label>
            {editing.kind === "restaurant_orders" && (
              <label className="block text-sm space-y-1">תפריט (JSON)
                <textarea dir="ltr" rows={14} className="w-full rounded-lg border px-3 py-2 font-mono text-[11px]"
                  value={editing.menuJson ?? ""} onChange={(e) => setEditing({ ...editing, menuJson: e.target.value })} />
              </label>
            )}
            <button onClick={saveEdit} className="px-5 py-2.5 rounded-xl bg-sky-600 text-white font-semibold">שמירה</button>
          </div>
        </div>
      )}

      {toast && <div className="fixed bottom-6 left-6 z-50 rounded-xl bg-slate-900 text-white px-4 py-3 text-sm shadow-lg">{toast}</div>}
    </div>
  );
}

function IconBtn({ children, title, onClick }: { children: React.ReactNode; title: string; onClick: () => void }) {
  return <button title={title} onClick={onClick} className="p-2 rounded-lg border hover:bg-slate-50">{children}</button>;
}

function CopyLine({ text, onCopy, small }: { text: string; onCopy: () => void; small?: boolean }) {
  return (
    <button
      onClick={() => { void navigator.clipboard?.writeText(text); onCopy(); }}
      dir="ltr"
      className={`inline-flex items-center gap-2 rounded-lg bg-white border font-mono ${small ? "px-2 py-0.5 text-[11px]" : "px-3 py-1.5 text-sm"}`}
    >
      {text} <Copy className="w-3.5 h-3.5" />
    </button>
  );
}
