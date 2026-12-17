import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { ChefHat, MessageSquare, Send, RefreshCw, Volume2, VolumeX, Bike, ShoppingBag, RotateCcw, CheckCircle2 } from "lucide-react";

const API_BASE = (import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "") + "/api";

interface Bot { id: number; name: string; kind: string; businessName: string; botUsername: string | null }
interface Line { menuId: string; name: string; sizeLabel: string | null; qty: number; extras: { name: string; price: number }[]; note: string | null; lineTotal: number }
interface Card {
  lines: Line[]; fulfillment: "delivery" | "pickup" | null; customerName: string | null; phone: string | null;
  address: string | null; notes: string | null; paymentMethod: string | null;
  subtotal: number; deliveryFee: number; total: number; missing: string[]; problems: string[];
}
interface Order {
  id: number; botId: number; source: string; customerName: string; phone: string; fulfillment: string; address: string | null;
  items: Line[]; notes: string | null; paymentMethod: string | null; total: number; status: string; createdAt: string;
}
interface Msg { role: "user" | "assistant"; content: string }

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, { credentials: "include", headers: { "Content-Type": "application/json" }, ...init });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

const STATUS: Record<string, { label: string; cls: string }> = {
  new: { label: "חדשה", cls: "bg-red-500 text-white" },
  preparing: { label: "בהכנה", cls: "bg-amber-400 text-slate-900" },
  ready: { label: "מוכנה", cls: "bg-emerald-500 text-white" },
  out: { label: "יצאה", cls: "bg-sky-500 text-white" },
  done: { label: "נמסרה", cls: "bg-slate-300 text-slate-700" },
  cancelled: { label: "בוטלה", cls: "bg-slate-200 text-slate-500 line-through" },
};
const NEXT: Record<string, { status: string; label: string }[]> = {
  new: [{ status: "preparing", label: "👨‍🍳 בהכנה" }],
  preparing: [{ status: "ready", label: "✅ מוכנה" }],
  ready: [{ status: "out", label: "🛵 יצאה" }, { status: "done", label: "📦 נאספה" }],
  out: [{ status: "done", label: "📦 נמסרה" }],
};

function beep() {
  try {
    const ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    [0, 0.25, 0.5].forEach((t) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = 880; o.type = "square"; g.gain.value = 0.15;
      o.connect(g); g.connect(ctx.destination);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.15);
    });
  } catch { /* audio blocked until user interaction */ }
}

export default function PizzeriaPage() {
  const [bots, setBots] = useState<Bot[]>([]);
  const [botId, setBotId] = useState<number | null>(null);
  const [tab, setTab] = useState<"kitchen" | "desk">("kitchen");
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<Bot[]>("/customer-bots")
      .then((b) => {
        const r = b.filter((x) => x.kind === "restaurant_orders");
        setBots(r);
        if (r[0]) setBotId(r[0].id);
      })
      .catch((e) => setErr(String(e.message ?? e)));
  }, []);

  return (
    <div dir="rtl" className="p-4 md:p-6 max-w-7xl mx-auto space-y-4">
      <header className="flex flex-wrap items-center gap-3 justify-between">
        <h1 className="text-2xl font-bold flex items-center gap-2"><ChefHat className="w-6 h-6 text-orange-500" /> הזמנות ומטבח</h1>
        <div className="flex items-center gap-2 flex-wrap">
          {bots.length > 1 && (
            <select className="rounded-lg border px-3 py-2 text-sm" value={botId ?? ""} onChange={(e) => setBotId(Number(e.target.value))}>
              {bots.map((b) => <option key={b.id} value={b.id}>{b.businessName}</option>)}
            </select>
          )}
          <div className="inline-flex rounded-xl border overflow-hidden text-sm">
            <button onClick={() => setTab("kitchen")} className={`px-4 py-2 flex items-center gap-1 ${tab === "kitchen" ? "bg-slate-900 text-white" : "bg-white"}`}><ChefHat className="w-4 h-4" /> מסך מטבח</button>
            <button onClick={() => setTab("desk")} className={`px-4 py-2 flex items-center gap-1 ${tab === "desk" ? "bg-slate-900 text-white" : "bg-white"}`}><MessageSquare className="w-4 h-4" /> סימולטור שיחה</button>
          </div>
        </div>
      </header>

      {err && <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{err}</div>}
      {!err && !bots.length && (
        <div className="rounded-2xl border bg-white p-6 text-sm">
          עוד אין בוט הזמנות. <Link href="/telegram-agents" className="text-sky-600 font-semibold">חברו את בוט NoNa בארסנל הטלגרם ←</Link>
        </div>
      )}
      {botId && tab === "kitchen" && <Kitchen botId={botId} />}
      {botId && tab === "desk" && <Desk botId={botId} key={botId} />}
    </div>
  );
}

// ─── Kitchen board ──────────────────────────────────────────────────────────

function Kitchen({ botId }: { botId: number }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [sound, setSound] = useState(true);
  const [showDone, setShowDone] = useState(false);
  const known = useRef<Set<number> | null>(null);

  async function load() {
    try {
      const o = await api<Order[]>(`/restaurant-orders?botId=${botId}`);
      const ids = new Set(o.map((x) => x.id));
      if (known.current && sound && o.some((x) => !known.current!.has(x.id) && x.status === "new")) beep();
      known.current = ids;
      setOrders(o);
    } catch { /* keep last state */ }
  }
  useEffect(() => {
    known.current = null;
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, sound]);

  async function setStatus(o: Order, status: string) {
    await api(`/restaurant-orders/${o.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
    void load();
  }

  const active = orders.filter((o) => !["done", "cancelled"].includes(o.status));
  const closed = orders.filter((o) => ["done", "cancelled"].includes(o.status));

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 text-sm">
        <span className="font-semibold">{active.length} הזמנות פתוחות</span>
        <button onClick={() => { setSound(!sound); if (!sound) beep(); }} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border">
          {sound ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />} {sound ? "צליל פעיל" : "צליל כבוי"}
        </button>
        <button onClick={load} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border"><RefreshCw className="w-4 h-4" /> רענון</button>
        <span className="text-xs text-muted-foreground">מתעדכן כל 5 שניות. לחיצה אחת על "צליל" מאשרת לדפדפן להשמיע התראות.</span>
      </div>
      {!active.length && <div className="rounded-2xl border border-dashed bg-white p-10 text-center text-muted-foreground">אין הזמנות פתוחות 🍕</div>}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {active.map((o) => <Ticket key={o.id} o={o} onStatus={setStatus} />)}
      </div>
      {closed.length > 0 && (
        <div>
          <button className="text-sm text-muted-foreground underline" onClick={() => setShowDone(!showDone)}>
            {showDone ? "הסתר" : "הצג"} הזמנות שנסגרו ({closed.length})
          </button>
          {showDone && <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 mt-3 opacity-70">{closed.map((o) => <Ticket key={o.id} o={o} onStatus={setStatus} />)}</div>}
        </div>
      )}
    </div>
  );
}

function Ticket({ o, onStatus }: { o: Order; onStatus: (o: Order, s: string) => void }) {
  const mins = Math.max(0, Math.round((Date.now() - new Date(o.createdAt).getTime()) / 60000));
  const st = STATUS[o.status] ?? STATUS.new;
  return (
    <div className={`rounded-2xl border-2 bg-white p-4 space-y-3 ${o.status === "new" ? "border-red-400 shadow-lg shadow-red-100" : "border-slate-200"}`}>
      <div className="flex items-center justify-between">
        <div className="text-xl font-black">#{o.id}</div>
        <span className={`text-xs font-bold px-2 py-1 rounded-full ${st.cls}`}>{st.label}</span>
      </div>
      <div className="flex items-center gap-2 text-sm font-semibold">
        {o.fulfillment === "delivery" ? <><Bike className="w-4 h-4" /> משלוח</> : <><ShoppingBag className="w-4 h-4" /> איסוף</>}
        <span className="text-muted-foreground font-normal">· לפני {mins} דק׳ · {o.source === "web" ? "אתר" : "טלגרם"}</span>
      </div>
      <ul className="space-y-1.5 text-[15px]">
        {o.items.map((l, i) => (
          <li key={i}>
            <b>{l.qty}×</b> {l.name}{l.sizeLabel ? ` (${l.sizeLabel})` : ""}
            {l.extras.length > 0 && <span className="text-orange-600"> + {l.extras.map((e) => e.name).join(", ")}</span>}
            {l.note && <div className="text-xs text-muted-foreground">↳ {l.note}</div>}
          </li>
        ))}
      </ul>
      {o.notes && <div className="text-sm bg-amber-50 rounded-lg p-2">📝 {o.notes}</div>}
      <div className="text-xs text-muted-foreground space-y-0.5 border-t pt-2">
        <div>👤 {o.customerName} · <a href={`tel:${o.phone}`} className="text-sky-600" dir="ltr">{o.phone}</a></div>
        {o.address && <div>📍 {o.address}</div>}
        <div>💳 {o.paymentMethod ?? "בעת קבלה"} · <b className="text-slate-900">{o.total}₪</b></div>
      </div>
      <div className="flex flex-wrap gap-2">
        {(NEXT[o.status] ?? []).filter((n) => !(o.status === "ready" && n.status === (o.fulfillment === "delivery" ? "done" : "out")))
          .map((n) => (
            <button key={n.status} onClick={() => onStatus(o, n.status)} className="flex-1 px-3 py-2 rounded-xl bg-slate-900 text-white text-sm font-bold hover:bg-slate-700">{n.label}</button>
          ))}
        {!["done", "cancelled"].includes(o.status) && (
          <button onClick={() => confirm(`לבטל את הזמנה #${o.id}? הלקוח יקבל הודעה.`) && onStatus(o, "cancelled")} className="px-3 py-2 rounded-xl border text-sm text-red-600">ביטול</button>
        )}
      </div>
    </div>
  );
}

// ─── Conversation simulator (same engine as the Telegram bot) ───────────────

function Desk({ botId }: { botId: number }) {
  const [history, setHistory] = useState<Msg[]>([]);
  const [card, setCard] = useState<Card | null>(null);
  const [ready, setReady] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState("");
  const [placed, setPlaced] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => endRef.current?.scrollIntoView({ behavior: "smooth" }), [history, busy]);

  async function sendMsg(t = text) {
    const msg = t.trim();
    if (!msg || busy) return;
    setText(""); setBusy(true); setError(null);
    const h: Msg[] = [...history, { role: "user", content: msg }];
    setHistory(h);
    try {
      const r = await api<{ reply: string; card: Card; readyToConfirm: boolean; model: string }>(`/customer-bots/${botId}/web-chat`, {
        method: "POST", body: JSON.stringify({ text: msg, history, card }),
      });
      setHistory([...h, { role: "assistant", content: r.reply }]);
      setCard(r.card); setReady(r.readyToConfirm); setModel(r.model);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }

  async function confirmOrder() {
    if (!card) return;
    try {
      const o = await api<{ id: number }>(`/customer-bots/${botId}/web-order`, { method: "POST", body: JSON.stringify({ card }) });
      setPlaced(o.id);
      setHistory((h) => [...h, { role: "assistant", content: `✅ ההזמנה #${o.id} התקבלה ונשלחה למטבח!` }]);
      setReady(false);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  }

  function reset() { setHistory([]); setCard(null); setReady(false); setPlaced(null); setError(null); }

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_380px]">
      <div className="rounded-2xl border bg-white flex flex-col h-[70vh]">
        <div className="px-4 py-3 border-b flex items-center justify-between text-sm">
          <span className="font-semibold">שיחת לקוח (אותו מנוע שרץ בבוט הטלגרם)</span>
          <button onClick={reset} className="inline-flex items-center gap-1 text-muted-foreground"><RotateCcw className="w-4 h-4" /> שיחה חדשה</button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-2 bg-[#e7f0f7]">
          {!history.length && (
            <div className="text-center text-sm text-muted-foreground mt-10 space-y-2">
              <div>נסו לכתוב כמו לקוח, למשל:</div>
              {["היי, אפשר 2 פיצות שלמות אחת עם פטריות?", "יש לכם משלוחים? כמה זה עולה?", "משולש מרגריטה וקולה, איסוף"].map((s) => (
                <button key={s} onClick={() => sendMsg(s)} className="block mx-auto px-3 py-1.5 rounded-full bg-white border text-slate-700">{s}</button>
              ))}
            </div>
          )}
          {history.map((m, i) => (
            <div key={i} className={`flex ${m.role === "user" ? "justify-start" : "justify-end"}`}>
              <div className={`max-w-[80%] rounded-2xl px-3 py-2 text-[14px] whitespace-pre-wrap shadow-sm ${m.role === "user" ? "bg-white" : "bg-[#d9fdd3]"}`}>{m.content}</div>
            </div>
          ))}
          {busy && <div className="flex justify-end"><div className="rounded-2xl px-3 py-2 bg-[#d9fdd3] text-sm text-muted-foreground">מקליד…</div></div>}
          {ready && card && !placed && (
            <div className="flex justify-end">
              <div className="rounded-2xl bg-white border-2 border-emerald-300 p-3 space-y-2 max-w-[85%]">
                <div className="text-sm font-bold">הכול נכון?</div>
                <div className="flex gap-2">
                  <button onClick={confirmOrder} className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-sm font-bold">✅ מאשר/ת — שלחו הזמנה</button>
                  <button onClick={() => { setReady(false); void sendMsg("רוצה לשנות משהו"); }} className="px-3 py-1.5 rounded-lg border text-sm">✏️ רוצה לשנות</button>
                </div>
              </div>
            </div>
          )}
          <div ref={endRef} />
        </div>
        {error && <div className="px-4 py-2 text-xs text-red-600 border-t">{error}</div>}
        <form className="p-3 border-t flex gap-2" onSubmit={(e) => { e.preventDefault(); void sendMsg(); }}>
          <input className="flex-1 rounded-xl border px-3 py-2" placeholder="כתבו הודעה…" value={text} onChange={(e) => setText(e.target.value)} disabled={busy} />
          <button className="px-4 rounded-xl bg-sky-600 text-white disabled:opacity-50" disabled={busy || !text.trim()}><Send className="w-4 h-4" /></button>
        </form>
      </div>

      <aside className="rounded-2xl border bg-white p-4 space-y-3 h-fit lg:sticky lg:top-4">
        <div className="flex items-center justify-between">
          <h3 className="font-bold">🧾 כרטיס הזמנה חי</h3>
          {model && <span className="text-[10px] text-muted-foreground" dir="ltr">{model}</span>}
        </div>
        {!card?.lines.length && <p className="text-sm text-muted-foreground">הכרטיס נבנה תוך כדי השיחה. המחירים מחושבים בשרת מתוך התפריט.</p>}
        {card && card.lines.length > 0 && (
          <>
            <ul className="space-y-1.5 text-sm">
              {card.lines.map((l, i) => (
                <li key={i} className="flex justify-between gap-2">
                  <span>{l.qty}× {l.name}{l.sizeLabel ? ` (${l.sizeLabel})` : ""}{l.extras.length ? ` + ${l.extras.map((e) => e.name).join(", ")}` : ""}</span>
                  <span className="font-semibold whitespace-nowrap">{l.lineTotal}₪</span>
                </li>
              ))}
            </ul>
            <div className="border-t pt-2 text-sm space-y-0.5">
              {card.deliveryFee > 0 && <div className="flex justify-between"><span>משלוח</span><span>{card.deliveryFee}₪</span></div>}
              <div className="flex justify-between font-black text-base"><span>סה״כ</span><span>{card.total}₪</span></div>
            </div>
          </>
        )}
        {card && (
          <dl className="text-sm space-y-1 border-t pt-2">
            <Row k="סוג" v={card.fulfillment === "delivery" ? "🛵 משלוח" : card.fulfillment === "pickup" ? "🥡 איסוף" : null} />
            <Row k="שם" v={card.customerName} />
            <Row k="טלפון" v={card.phone} />
            {card.fulfillment === "delivery" && <Row k="כתובת" v={card.address} />}
            <Row k="תשלום" v={card.paymentMethod} />
            <Row k="הערות" v={card.notes} />
          </dl>
        )}
        {card && (card.missing.length > 0 || card.problems.length > 0) && (
          <div className="text-xs space-y-1">
            {card.missing.length > 0 && <div className="text-amber-700">חסר: {card.missing.join(", ")}</div>}
            {card.problems.map((p) => <div key={p} className="text-red-600">⚠️ {p}</div>)}
          </div>
        )}
        {placed && <div className="rounded-xl bg-emerald-50 text-emerald-800 p-3 text-sm flex items-center gap-2"><CheckCircle2 className="w-4 h-4" /> נשלחה למטבח כהזמנה #{placed}</div>}
      </aside>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string | null }) {
  return (
    <div className="flex gap-2">
      <dt className="text-muted-foreground w-14 shrink-0">{k}</dt>
      <dd className={v ? "font-medium" : "text-slate-300"}>{v ?? "—"}</dd>
    </div>
  );
}
