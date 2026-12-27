import { useMemo, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, CheckCircle2, Package, Pencil, Plus, RefreshCcw, Search, Trash2 } from 'lucide-react';
import {
  getListDeliveriesQueryKey,
  useCreateDelivery,
  useDeleteDelivery,
  useListDeliveries,
  useUpdateDelivery,
  type Delivery,
} from '@workspace/api-client-react';

const emptyForm = { name: '', aliases: '', envelopePrice: '', trunkPrice: '', specialPrice: '', notes: '', active: true };
const money = (value: number | null | undefined) => (value ? `₪${value}` : '—');

/** Delivery prices per route: what the bot answers to "מ משלוח בב ים". */
export default function DeliveriesPage() {
  const query = useListDeliveries();
  const create = useCreateDelivery();
  const update = useUpdateDelivery();
  const remove = useDeleteDelivery();
  const client = useQueryClient();
  const [editing, setEditing] = useState<Delivery | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [search, setSearch] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = create.isPending || update.isPending || remove.isPending;
  // Approved on the page but the list has not reloaded yet: hide at once.
  const [approvedIds, setApprovedIds] = useState<number[]>([]);
  const all = useMemo(() => (query.data ?? []).map((row) => (approvedIds.includes(row.id) ? { ...row, pending: false } : row)), [query.data, approvedIds]);
  const rows = useMemo(() => all.filter((row) => !row.pending), [all]);
  const pending = useMemo(() => all.filter((row) => row.pending), [all]);
  const visible = useMemo(() => {
    const needle = search.trim();
    return needle ? rows.filter((row) => [row.name, ...row.aliases].some((value) => value.includes(needle))) : rows;
  }, [rows, search]);
  const payload = (row: Delivery, changes: Partial<{ pending: boolean }> = {}) => ({
    name: row.name, aliases: row.aliases, envelopePrice: row.envelopePrice ?? null, trunkPrice: row.trunkPrice ?? null,
    fixedSpecialPrice: row.fixedSpecialPrice ?? null, notes: row.notes, active: row.active, pending: row.pending, ...changes,
  });
  const approve = (row: Delivery) => {
    setApprovedIds((ids) => [...ids, row.id]);
    setFeedback(`„${row.name}” אושר — הבוט עונה איתו מעכשיו.`);
    setError(null);
    update.mutate({ id: row.id, data: payload(row, { pending: false }) }, {
      onSuccess: refresh,
      onError: (reason) => {
        setApprovedIds((ids) => ids.filter((id) => id !== row.id));
        setFeedback(null);
        setError(reason instanceof Error ? reason.message : `לא ניתן לאשר את „${row.name}”.`);
      },
    });
  };

  const reset = () => { setEditing(null); setForm(emptyForm); setError(null); };
  const refresh = () => void client.invalidateQueries({ queryKey: getListDeliveriesQueryKey() });
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const price = (value: string) => (value.trim() ? Number(value) : null);
    const data = {
      name: form.name.trim().replace(/\s*(?:<=>|<->|↔)\s*/g, ' ⇔ '),
      aliases: form.aliases.split(',').map((alias) => alias.trim()).filter(Boolean),
      envelopePrice: price(form.envelopePrice),
      trunkPrice: price(form.trunkPrice),
      fixedSpecialPrice: price(form.specialPrice),
      notes: form.notes.trim(),
      active: form.active,
    };
    if (data.name.length < 3 || [data.envelopePrice, data.trunkPrice, data.fixedSpecialPrice].some((value) => value !== null && !(value > 0))) {
      setError('מלאו מסלול (למשל בב ים) ומחירים במספרים.');
      return;
    }
    setError(null);
    const onSuccess = () => { refresh(); setFeedback(editing?.pending ? 'המסלול תוקן ואושר — הבוט עונה איתו מעכשיו.' : editing ? 'מחירי המשלוח עודכנו, והבוט עונה איתם מעכשיו.' : 'המשלוח נוסף, והבוט עונה איתו מעכשיו.'); reset(); };
    const onError = (reason: unknown) => setError(reason instanceof Error ? reason.message : 'לא ניתן לשמור.');
    if (editing) update.mutate({ id: editing.id, data }, { onSuccess, onError });
    else create.mutate({ data }, { onSuccess, onError });
  };
  const startEdit = (row: Delivery) => {
    setEditing(row);
    setForm({ name: row.name, aliases: row.aliases.join(', '), envelopePrice: row.envelopePrice ? String(row.envelopePrice) : '', trunkPrice: row.trunkPrice ? String(row.trunkPrice) : '', specialPrice: row.fixedSpecialPrice ? String(row.fixedSpecialPrice) : '', notes: row.notes, active: row.active });
    setFeedback(null); setError(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const deleteRow = (row: Delivery) => {
    if (!window.confirm(`למחוק את מחירי המשלוח של „${row.name}”?`)) return;
    remove.mutate({ id: row.id }, {
      onSuccess: () => { refresh(); if (editing?.id === row.id) reset(); setFeedback('מחירי המשלוח נמחקו.'); },
      onError: (reason) => setError(reason instanceof Error ? reason.message : 'לא ניתן למחוק.'),
    });
  };

  return (
    <div className="animate-rise-in">
      <header className="mb-7">
        <p className="mb-2 text-xs font-extrabold tracking-[.16em] text-primary">מחירון / משלוחים</p>
        <h1 className="text-3xl font-extrabold tracking-tight sm:text-4xl">מחירון משלוחים.</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
          כשכותבים לבוט <strong>מ משלוח בב ים</strong> הוא עונה עם שלוש קטגוריות: שקית / מעטפה (מסירה תוך מספר שעות),
          תופס פגאז' / למקדים (מסירה תוך 3–4 שעות), וספיישל — שהוא מחיר הנסיעה הרגיל מהמחירון, ולכן לא צריך להזין אותו.
        </p>
      </header>

      {feedback && <p role="status" className="mb-5 rounded-xl bg-secondary px-4 py-3 text-sm font-bold" data-testid="status-delivery-feedback">{feedback}</p>}
      <section className="mb-7 rounded-2xl border border-border bg-card p-5 shadow-sm sm:p-6">
        <div className="mb-5 flex items-center gap-2">
          <div className="grid size-9 place-items-center rounded-lg bg-secondary text-primary"><Plus className="size-4" /></div>
          <h2 className="text-lg font-extrabold">{editing ? 'עריכת מחירי משלוח' : 'משלוח חדש'}</h2>
        </div>
        <form onSubmit={save} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-bold"><span>מסלול</span>
              <input required value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} className="input-base" placeholder="בב ים" data-testid="input-delivery-name" />
              <span className="text-xs font-normal text-muted-foreground">אפשר בקיצורים — "בב ים" יישמר כ"בני ברק ⇔ ירושלים".</span></label>
            <label className="grid gap-1.5 text-sm font-bold"><span>כינויים (מופרדים בפסיק, לא חובה)</span>
              <input value={form.aliases} onChange={(event) => setForm({ ...form, aliases: event.target.value })} className="input-base" placeholder="בב ים, ים בב" data-testid="input-delivery-aliases" /></label>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-bold"><span>✉️ שקית / מעטפה (₪)</span>
              <input type="number" min="1" inputMode="numeric" dir="ltr" value={form.envelopePrice} onChange={(event) => setForm({ ...form, envelopePrice: event.target.value })} className="input-base font-mono" placeholder="80" data-testid="input-delivery-envelope" />
              <span className="text-xs font-normal text-muted-foreground">מסירה תוך מספר שעות</span></label>
            <label className="grid gap-1.5 text-sm font-bold"><span>🧳 תופס פגאז' / למקדים (₪)</span>
              <input type="number" min="1" inputMode="numeric" dir="ltr" value={form.trunkPrice} onChange={(event) => setForm({ ...form, trunkPrice: event.target.value })} className="input-base font-mono" placeholder="120" data-testid="input-delivery-trunk" />
              <span className="text-xs font-normal text-muted-foreground">מסירה תוך 3–4 שעות</span></label>
          </div>
          <label className="grid gap-1.5 text-sm font-bold"><span>🚖 ספיישל (₪, לא חובה)</span>
            <input type="number" min="1" inputMode="numeric" dir="ltr" value={form.specialPrice} onChange={(event) => setForm({ ...form, specialPrice: event.target.value })} className="input-base font-mono sm:max-w-xs" placeholder="ריק = מחיר נסיעה" data-testid="input-delivery-special" />
            <span className="text-xs font-normal text-muted-foreground">ריק = מחיר נסיעה ל־4 מקומות מהמחירון.</span></label>
          <label className="grid gap-1.5 text-sm font-bold"><span>הערה ללקוח (לא חובה)</span>
            <input value={form.notes} maxLength={500} onChange={(event) => setForm({ ...form, notes: event.target.value })} className="input-base" placeholder="למשל: לא כולל קומות" data-testid="input-delivery-notes" /></label>
          <label className="flex items-center gap-2 text-sm font-bold"><input type="checkbox" checked={form.active} onChange={(event) => setForm({ ...form, active: event.target.checked })} /> פעיל — הבוט עונה עם המחירים</label>
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-primary-foreground disabled:opacity-50" data-testid="button-save-delivery">
              <Check className="size-4" /> {busy ? 'שומר…' : editing ? 'שמירת שינוי' : 'הוספה'}
            </button>
            {editing && <button type="button" onClick={reset} className="min-h-10 rounded-lg bg-secondary px-4 text-sm font-bold">ביטול</button>}
          </div>
        </form>
        {error && <p role="alert" className="mt-3 text-sm font-bold text-destructive" data-testid="status-delivery-error">{error}</p>}
      </section>

      {pending.length > 0 && <section className="mb-7 rounded-2xl border border-primary/40 bg-secondary/40 p-4 shadow-sm sm:p-5" data-testid="list-deliveries-pending">
        <h2 className="text-lg font-extrabold">ממתינים לאישור שלך ({pending.length})</h2>
        <p className="mb-4 mt-1 text-xs text-muted-foreground">מסלולים שהועלו מרשימה, ומסלולים שמישהו ביקש בבוט ואין להם מחיר משלוח. הבוט עוד לא עונה איתם. לחצו ✓ על מסלול שהמחיר שלו נכון, ✏️ כדי לתקן לפני האישור, או 🗑 כדי לוותר.</p>
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-secondary/60 text-xs text-muted-foreground"><tr>
              <th className="px-4 py-2 text-right">מסלול</th><th className="px-4 py-2 text-right">✉️ שקית / מעטפה</th><th className="px-4 py-2 text-right">🧳 פגאז'</th><th className="px-4 py-2 text-right">🚖 ספיישל</th><th className="px-4 py-2" />
            </tr></thead>
            <tbody className="divide-y divide-border">
              {pending.map((row) => (
                <tr key={row.id}>
                  <td className="px-4 py-2"><strong>{row.name}</strong>{row.sourceNote && <div className="text-xs text-muted-foreground">{row.sourceNote}</div>}</td>
                  <td className="px-4 py-2 font-mono">{money(row.envelopePrice)}</td>
                  <td className="px-4 py-2 font-mono">{money(row.trunkPrice)}</td>
                  <td className="px-4 py-2 font-mono">{row.fixedSpecialPrice ? money(row.fixedSpecialPrice) : row.specialPrice ? <span title="מחיר נסיעה">{money(row.specialPrice)} <span className="text-xs text-muted-foreground">(נסיעה)</span></span> : '—'}</td>
                  <td className="px-4 py-2"><div className="flex justify-end gap-1">
                    <button type="button" onClick={() => approve(row)} className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-primary px-3 text-xs font-bold text-primary-foreground disabled:opacity-50" aria-label={`אישור ${row.name}`} data-testid={`button-approve-delivery-${row.id}`}><CheckCircle2 className="size-4" /> אישור</button>
                    <button type="button" onClick={() => startEdit(row)} className="grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-primary" aria-label={`עריכת ${row.name}`}><Pencil className="size-4" /></button>
                    <button type="button" onClick={() => deleteRow(row)} disabled={busy} className="grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-destructive disabled:opacity-50" aria-label={`מחיקת ${row.name}`}><Trash2 className="size-4" /></button>
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>}

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-extrabold">מסלולי משלוח פעילים ({rows.length})</h2>
        <div className="flex items-center gap-2">
          <label className="relative"><Search className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input value={search} onChange={(event) => setSearch(event.target.value)} className="input-base pr-9" placeholder="חיפוש מסלול" data-testid="input-delivery-search" /></label>
          <button type="button" onClick={() => void query.refetch()} disabled={query.isFetching} className="inline-flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm font-bold text-muted-foreground hover:bg-secondary" aria-label="רענון">
            <RefreshCcw className={`size-4 ${query.isFetching ? 'animate-spin' : ''}`} /> רענון
          </button>
        </div>
      </div>
      {query.isLoading ? <p className="text-sm text-muted-foreground">טוען…</p>
        : query.isError ? <div role="alert" className="rounded-xl border border-destructive p-4 text-sm">לא הצלחנו לטעון את מחירי המשלוחים. <button type="button" onClick={() => void query.refetch()} className="font-bold underline">נסו שוב</button></div>
        : !visible.length ? <div className="rounded-2xl border border-dashed border-border bg-card p-10 text-center text-sm text-muted-foreground"><Package className="mx-auto mb-3 size-6" />{rows.length ? 'לא נמצאו מסלולים.' : 'עוד אין מחירי משלוח. הוסיפו את המסלול הראשון למעלה.'}</div>
        : <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm" data-testid="list-deliveries">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-secondary/60 text-xs text-muted-foreground"><tr>
              <th className="px-4 py-3 text-right">מסלול</th><th className="px-4 py-3 text-right">✉️ שקית / מעטפה</th><th className="px-4 py-3 text-right">🧳 פגאז'</th><th className="px-4 py-3 text-right">🚖 ספיישל</th><th className="px-4 py-3" />
            </tr></thead>
            <tbody className="divide-y divide-border">
              {visible.map((row) => (
                <tr key={row.id} className={row.active ? '' : 'opacity-50'}>
                  <td className="px-4 py-3"><strong>{row.name}</strong>{row.aliases.length > 0 && <div className="text-xs text-muted-foreground">{row.aliases.join(' · ')}</div>}{row.notes && <div className="text-xs text-muted-foreground">📝 {row.notes}</div>}</td>
                  <td className="px-4 py-3 font-mono">{money(row.envelopePrice)}</td>
                  <td className="px-4 py-3 font-mono">{money(row.trunkPrice)}</td>
                  <td className="px-4 py-3 font-mono" title={row.fixedSpecialPrice ? 'ספיישל קבוע' : 'מחיר נסיעה ל־4 מקומות מהמחירון'}>{row.specialPrice ? <>{money(row.specialPrice)}{!row.fixedSpecialPrice && <span className="text-xs text-muted-foreground"> (נסיעה)</span>}</> : <span className="text-xs text-muted-foreground">אין במחירון</span>}</td>
                  <td className="px-4 py-3"><div className="flex justify-end gap-1">
                    <button type="button" onClick={() => startEdit(row)} className="grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-primary" aria-label={`עריכת ${row.name}`}><Pencil className="size-4" /></button>
                    <button type="button" onClick={() => deleteRow(row)} disabled={busy} className="grid size-9 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-destructive disabled:opacity-50" aria-label={`מחיקת ${row.name}`}><Trash2 className="size-4" /></button>
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>}
    </div>
  );
}
