import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CheckCircle, Warning, Plus, Trash, ArrowCounterClockwise } from '@phosphor-icons/react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { api, apiUrl, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { inr } from '@/lib/money';
import { cn } from '@/lib/utils';
import { Hint, toNum, fromNum } from './shared';

const STATUS = {
  ai_read: ['Read by AI', 'bg-accent text-accent-foreground'],
  checked: ['Checked', 'bg-success/15 text-success'],
  excluded: ['Not used', 'bg-muted text-muted-foreground'],
};

const useCostBook = () => useQuery({ queryKey: ['cost-book'], queryFn: async () => (await api.get('/cost-book')).data });

export default function CostBookTab() {
  const { can } = useAuth();
  const canWrite = can('pricing:write');
  const { data, isLoading } = useCostBook();
  const [openId, setOpenId] = useState(null);
  if (isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  const records = data?.records || [];
  const open = records.find((r) => r.id === openId);
  const checked = records.filter((r) => r.status === 'checked').length;
  const failed = records.filter((r) => r.read_error).length;
  return (
    <div className="space-y-4">
      <Hint>
        Your notebook pages: what each past decoration cost, what was quoted and what it sold for. When a customer sends a photo,
        the bot prices it from the <b>rate card</b> below and the closest past decorations, and never goes below <b>cost + the margin</b> set in
        AI Agent → Behaviour. These numbers are internal: the customer only ever hears an approximate range.
      </Hint>

      <RateCard rates={data?.rates || []} canWrite={canWrite} />

      <div>
        <h2 className="mb-2 flex flex-wrap items-baseline gap-x-3 text-sm font-extrabold">
          Notebook pages <span className="text-xs font-normal text-muted-foreground">{records.length} pages · {checked} checked{failed ? ` · ${failed} could not be read` : ''}</span>
        </h2>
        {!records.length && <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No pages yet. They are imported from the cost book documents.</p>}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {records.map((r) => {
            const [label, tone] = STATUS[r.status];
            return (
              <button key={r.id} type="button" onClick={() => setOpenId(r.id)} className="overflow-hidden rounded-xl border bg-card text-left hover:shadow-md">
                {r.has_photo ? <img src={apiUrl(`/cost-book/${r.id}/photo`)} alt="" loading="lazy" className="aspect-square w-full object-cover" />
                  : <div className="flex aspect-square items-center justify-center bg-muted text-xs text-muted-foreground">No photo</div>}
                <div className="space-y-0.5 p-2.5">
                  <p className="flex items-center gap-1.5 text-sm font-bold"><span className="font-mono">{r.ref}</span>
                    {r.read_error ? <Warning size={14} className="text-destructive" /> : <span className={cn('ml-auto rounded-full px-1.5 py-0.5 text-[10px] font-bold', tone)}>{label}</span>}</p>
                  <p className="truncate text-xs text-muted-foreground">{r.title || r.features?.theme || '—'}</p>
                  <p className="text-xs">Cost {inr(r.store_total)} · Quote {inr(r.customer_total)}</p>
                  <p className="text-xs font-bold">Sold {r.final_min ? (r.final_max && Number(r.final_max) !== Number(r.final_min) ? `${inr(r.final_min)}–${inr(r.final_max)}` : inr(r.final_min)) : '—'}</p>
                </div>
              </button>
            );
          })}
        </div>
      </div>
      {open && <RecordSheet key={open.id} record={open} kinds={data.kinds} canWrite={canWrite} onClose={() => setOpenId(null)} />}
    </div>
  );
}

function RateCard({ rates, canWrite }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: async ({ kind, body }) => (await api.put(`/cost-book/rates/${kind}`, body)).data.rates,
    onSuccess: (r) => { qc.setQueryData(['cost-book'], (d) => ({ ...d, rates: r })); toast.success('Rate saved'); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Rate card</CardTitle>
        <CardDescription>Typical price per piece (or per decoration for transport and labour), worked out from the notebook pages. Change a number to set it by hand.</CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <table className="w-full min-w-[560px] text-sm">
          <thead><tr className="text-left text-xs text-muted-foreground"><th className="py-1.5 font-bold">Item</th><th className="font-bold">Per</th><th className="font-bold">Our cost</th><th className="font-bold">Customer price</th><th className="font-bold">From</th><th /></tr></thead>
          <tbody>{rates.map((r) => <RateRow key={r.kind} r={r} canWrite={canWrite} onSave={(body) => save.mutate({ kind: r.kind, body })} />)}</tbody>
        </table>
      </CardContent>
    </Card>
  );
}

function RateRow({ r, canWrite, onSave }) {
  const [s, setS] = useState(fromNum(r.store_unit));
  const [c, setC] = useState(fromNum(r.customer_unit));
  useEffect(() => { setS(fromNum(r.store_unit)); setC(fromNum(r.customer_unit)); }, [r.store_unit, r.customer_unit]);
  const dirty = String(s) !== String(fromNum(r.store_unit)) || String(c) !== String(fromNum(r.customer_unit));
  return (
    <tr className="border-t">
      <td className="py-1.5 pr-2">{r.label}</td>
      <td className="pr-2 text-xs text-muted-foreground">{r.unit === 'job' ? 'decoration' : 'piece'}</td>
      <td className="pr-2"><Input type="number" min={0} step="0.01" value={s} disabled={!canWrite} onChange={(e) => setS(e.target.value)} className="h-8 w-24" aria-label={`${r.label} cost`} /></td>
      <td className="pr-2"><Input type="number" min={0} step="0.01" value={c} disabled={!canWrite} onChange={(e) => setC(e.target.value)} className="h-8 w-24" aria-label={`${r.label} customer price`} /></td>
      <td className="pr-2 text-xs text-muted-foreground">{r.is_manual ? 'set by hand' : `${r.samples} entr${r.samples === 1 ? 'y' : 'ies'}`}</td>
      <td className="whitespace-nowrap text-right">
        {canWrite && dirty && <Button size="sm" onClick={() => onSave({ store_unit: toNum(s), customer_unit: toNum(c) })}>Save</Button>}
        {canWrite && r.is_manual && !dirty && <Button size="sm" variant="ghost" onClick={() => onSave({ reset: true })} title="Use the value from the notebook pages"><ArrowCounterClockwise size={14} /></Button>}
      </td>
    </tr>
  );
}

function RecordSheet({ record, kinds, canWrite, onClose }) {
  const qc = useQueryClient();
  const [f, setF] = useState(() => ({
    title: record.title || '', event_date: record.event_date ? String(record.event_date).slice(0, 10) : '',
    items: (record.items || []).map((it) => ({ ...it, qty: fromNum(it.qty), store_total: fromNum(it.store_total), customer_total: fromNum(it.customer_total) })),
    store_total: fromNum(record.store_total), customer_total: fromNum(record.customer_total), final_min: fromNum(record.final_min), final_max: fromNum(record.final_max),
  }));
  const setItem = (i, k) => (v) => setF((x) => ({ ...x, items: x.items.map((it, j) => (j === i ? { ...it, [k]: v?.target ? v.target.value : v } : it)) }));
  const save = useMutation({
    mutationFn: async (status) => (await api.patch(`/cost-book/${record.id}`, {
      title: f.title || null, event_date: f.event_date || null,
      items: f.items.filter((it) => it.name.trim()).map((it) => ({ name: it.name.trim(), kind: it.kind, qty: toNum(it.qty), store_total: toNum(it.store_total), customer_total: toNum(it.customer_total) })),
      store_total: toNum(f.store_total), customer_total: toNum(f.customer_total), final_min: toNum(f.final_min), final_max: toNum(f.final_max),
      ...(status ? { status } : {}),
    })).data,
    onSuccess: (r) => {
      qc.setQueryData(['cost-book'], (d) => ({ ...d, records: d.records.map((x) => (x.id === r.record.id ? r.record : x)), rates: r.rates }));
      toast.success('Saved. The rate card is updated.');
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const kindOptions = kinds.map((k) => [k.key, k.label]);
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto data-[side=right]:sm:max-w-3xl">
        <SheetHeader>
          <SheetTitle>{record.ref} {record.title ? `· ${record.title}` : ''}</SheetTitle>
          <SheetDescription>Compare with the notebook page and correct anything the AI misread. Saving updates the rate card.</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 px-4 pb-6">
          {record.read_error && <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">The AI could not read this page ({record.read_error}). Type the rows below, or it will be read again on the next import.</p>}
          <div className="grid gap-3 md:grid-cols-2">
            {record.has_photo && <img src={apiUrl(`/cost-book/${record.id}/photo`)} alt="Decoration" className="w-full rounded-lg border" />}
            {record.has_sheet && <a href={apiUrl(`/cost-book/${record.id}/sheet`)} target="_blank" rel="noreferrer"><img src={apiUrl(`/cost-book/${record.id}/sheet`)} alt="Notebook page" className="w-full rounded-lg border" /></a>}
          </div>
          <fieldset disabled={!canWrite} className="space-y-3">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <label className="col-span-2 text-xs font-bold">Name<Input value={f.title} onChange={(e) => setF((x) => ({ ...x, title: e.target.value }))} /></label>
              <label className="col-span-2 text-xs font-bold sm:col-span-1">Date<Input type="date" value={f.event_date} onChange={(e) => setF((x) => ({ ...x, event_date: e.target.value }))} /></label>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-sm">
                <thead><tr className="text-left text-xs text-muted-foreground"><th className="font-bold">Item</th><th className="font-bold">Kind</th><th className="font-bold">Qty</th><th className="font-bold">Cost ₹</th><th className="font-bold">Customer ₹</th><th /></tr></thead>
                <tbody>
                  {f.items.map((it, i) => (
                    <tr key={i} className="border-t">
                      <td className="py-1 pr-1"><Input className="h-8" value={it.name} onChange={setItem(i, 'name')} aria-label="Item" /></td>
                      <td className="pr-1"><NativeSelect className="h-8" value={it.kind} onChange={setItem(i, 'kind')} options={kindOptions} aria-label="Kind" /></td>
                      <td className="pr-1"><Input className="h-8 w-20" type="number" min={0} value={it.qty} onChange={setItem(i, 'qty')} aria-label="Quantity" /></td>
                      <td className="pr-1"><Input className="h-8 w-24" type="number" min={0} value={it.store_total} onChange={setItem(i, 'store_total')} aria-label="Cost" /></td>
                      <td className="pr-1"><Input className="h-8 w-24" type="number" min={0} value={it.customer_total} onChange={setItem(i, 'customer_total')} aria-label="Customer price" /></td>
                      <td><Button type="button" size="icon" variant="ghost" aria-label="Remove row" onClick={() => setF((x) => ({ ...x, items: x.items.filter((_, j) => j !== i) }))}><Trash size={14} /></Button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => setF((x) => ({ ...x, items: [...x.items, { name: '', kind: 'props', qty: '', store_total: '', customer_total: '' }] }))}><Plus size={14} /> Add row</Button>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[['store_total', 'Total cost'], ['customer_total', 'Total quoted'], ['final_min', 'Sold for (from)'], ['final_max', 'Sold for (to)']].map(([k, l]) => (
                <label key={k} className="text-xs font-bold">{l}<Input type="number" min={0} value={f[k]} onChange={(e) => setF((x) => ({ ...x, [k]: e.target.value }))} /></label>
              ))}
            </div>
          </fieldset>
          {canWrite && (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => save.mutate('checked')} disabled={save.isPending}><CheckCircle size={16} /> Save and mark checked</Button>
              <Button variant="outline" onClick={() => save.mutate()} disabled={save.isPending}>Save</Button>
              {record.status !== 'excluded'
                ? <Button variant="ghost" onClick={() => save.mutate('excluded')} disabled={save.isPending}>Don’t use this page</Button>
                : <Button variant="ghost" onClick={() => save.mutate('ai_read')} disabled={save.isPending}>Use this page again</Button>}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
