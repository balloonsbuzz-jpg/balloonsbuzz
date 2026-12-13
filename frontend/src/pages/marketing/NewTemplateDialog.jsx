// Templates → New template: write a WhatsApp template and send it to Meta for approval.
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { PaperPlaneTilt, Plus, X } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { NativeSelect } from '@/components/ui/native-select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, errorMessage } from '@/lib/api';
import { TemplatePreview } from './followupPlan';
import { PURPOSE_LABEL } from './TemplatesPage';

const LANGUAGES = [['en', 'English'], ['en_US', 'English (US)'], ['en_GB', 'English (UK)'], ['hi', 'Hindi'], ['te', 'Telugu'], ['ta', 'Tamil'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi']];
const CATEGORIES = [
  ['UTILITY', 'Utility: an update the customer asked for (booking, order, enquiry). Cheaper; no offers allowed.'],
  ['MARKETING', 'Marketing: offers, festival greetings, reminders to book. Meta may move a template here.'],
];
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+/, '').slice(0, 100);
const blanks = (body) => [...new Set([...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);

function Row({ label, hint, children, count }) {
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2"><p className="text-sm font-bold">{label}</p>{count && <span className="text-xs text-muted-foreground">{count}</span>}</div>
      {children}
      {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** @param {{ variables: {key,label,example}[], purposes: string[], numbers?: object[], onClose: () => void }} props */
export default function NewTemplateDialog({ variables = [], purposes = [], numbers = [], onClose }) {
  const qc = useQueryClient();
  const [t, setT] = useState({ name: '', category: 'UTILITY', language: 'en', header: '', body: '', footer: '', buttons: [], examples: {}, map: {}, purpose: '', account_id: '' });
  const set = (patch) => setT((x) => ({ ...x, ...patch }));
  const nums = blanks(t.body);
  const several = numbers.length > 1;

  const addBlank = () => set({ body: `${t.body}${t.body && !t.body.endsWith(' ') ? ' ' : ''}{{${(nums.at(-1) || 0) + 1}}}` });
  const preview = t.body.replace(/\{\{\s*(\d+)\s*\}\}/g, (all, n) => t.examples[n] || all);

  const create = useMutation({
    mutationFn: async () => (await api.post('/templates', {
      name: t.name, category: t.category, language: t.language,
      header: t.header.trim() || undefined, body: t.body.trim(), footer: t.footer.trim() || undefined,
      buttons: t.buttons.map((b) => b.trim()).filter(Boolean),
      examples: nums.map((n) => (t.examples[n] || '').trim()),
      variable_map: Object.fromEntries(nums.filter((n) => t.map[n]).map((n) => [String(n), t.map[n]])),
      purpose: t.purpose || null,
      ...(t.account_id ? { account_id: t.account_id } : {}),
    })).data.template,
    onSuccess: (tpl) => {
      qc.invalidateQueries({ queryKey: ['templates'] });
      toast.success(`"${tpl.name}" sent to Meta for approval. It usually takes a few minutes, sometimes up to a day.`);
      onClose();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const ready = t.name && t.body.trim() && nums.every((n) => (t.examples[n] || '').trim());

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>New template</DialogTitle>
          <DialogDescription>Write the message and send it to Meta. Once approved it can be used in broadcasts, follow-ups, birthday messages, flows and the API.</DialogDescription>
        </DialogHeader>

        <div className="grid gap-5 md:grid-cols-[1fr_260px]">
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Row label="Name" hint="Small letters, numbers and _ (typing spaces is fine)">
                <Input value={t.name} onChange={(e) => set({ name: slug(e.target.value) })} placeholder="diwali_offer_2026" aria-label="Template name" />
              </Row>
              <Row label="Language">
                <NativeSelect value={t.language} onChange={(v) => set({ language: v || 'en' })} options={LANGUAGES} aria-label="Language" />
              </Row>
            </div>
            {several && (
              <Row label="Number" hint="Templates belong to one WhatsApp number">
                <NativeSelect value={t.account_id} onChange={(v) => set({ account_id: v || '' })} placeholder="Main number" aria-label="WhatsApp number"
                  options={numbers.map((n) => [n.id, n.brand_name || `+${n.display_phone}`])} />
              </Row>
            )}
            <Row label="Category">
              <div className="space-y-1.5">
                {CATEGORIES.map(([v, text]) => (
                  <label key={v} className="flex cursor-pointer items-start gap-2 text-sm">
                    <input type="radio" name="category" className="mt-1" checked={t.category === v} onChange={() => set({ category: v })} />
                    <span>{text}</span>
                  </label>
                ))}
              </div>
            </Row>
            <Row label="Heading (optional)" count={`${t.header.length}/60`}>
              <Input value={t.header} maxLength={60} onChange={(e) => set({ header: e.target.value })} placeholder="Your booking" aria-label="Heading" />
            </Row>
            <Row label="Message" count={`${t.body.length}/1024`} hint="Blanks {{1}}, {{2}}… are filled per customer (e.g. their name). The message can't start or end with a blank.">
              <Textarea value={t.body} maxLength={1024} rows={5} onChange={(e) => set({ body: e.target.value })} aria-label="Message"
                placeholder="Hi {{1}}, your balloon decoration for {{2}} is confirmed. See you soon!" />
              <Button type="button" size="sm" variant="outline" className="mt-1.5" onClick={addBlank}><Plus size={13} /> Add a blank {`{{${(nums.at(-1) || 0) + 1}}}`}</Button>
            </Row>
            {nums.length > 0 && (
              <div className="space-y-2 rounded-lg border p-3">
                <p className="text-sm font-bold">Blanks</p>
                {nums.map((n) => (
                  <div key={n} className="grid items-center gap-2 sm:grid-cols-[50px_1fr_1fr]">
                    <span className="font-mono text-sm font-bold">{`{{${n}}}`}</span>
                    <Input value={t.examples[n] || ''} onChange={(e) => set({ examples: { ...t.examples, [n]: e.target.value } })} placeholder="Example for Meta, e.g. Kavya" aria-label={`Example for blank ${n}`} />
                    <NativeSelect value={t.map[n] || ''} onChange={(v) => set({ map: { ...t.map, [n]: v || '' } })} placeholder="Filled from… (can set later)" aria-label={`Blank ${n} filled from`}
                      options={variables.map((v) => [v.key, v.label])} />
                  </div>
                ))}
              </div>
            )}
            <Row label="Footer (optional)" count={`${t.footer.length}/60`}>
              <Input value={t.footer} maxLength={60} onChange={(e) => set({ footer: e.target.value })} placeholder="BalloonsBuzz" aria-label="Footer" />
            </Row>
            <Row label="Reply buttons (optional)" hint="Up to 10, 25 characters each. Tip: a “Not interested” button lets customers stop marketing messages.">
              <div className="space-y-1.5">
                {t.buttons.map((b, i) => (
                  <div key={i} className="flex items-center gap-1.5">
                    <Input value={b} maxLength={25} onChange={(e) => set({ buttons: t.buttons.map((x, j) => (j === i ? e.target.value : x)) })} aria-label={`Button ${i + 1}`} />
                    <Button type="button" size="icon" variant="ghost" aria-label={`Remove button ${i + 1}`} onClick={() => set({ buttons: t.buttons.filter((_, j) => j !== i) })}><X size={14} /></Button>
                  </div>
                ))}
                {t.buttons.length < 10 && <Button type="button" size="sm" variant="outline" onClick={() => set({ buttons: [...t.buttons, ''] })}><Plus size={13} /> Add a button</Button>}
              </div>
            </Row>
            <Row label="Used for (optional)">
              <NativeSelect value={t.purpose} onChange={(v) => set({ purpose: v || '' })} placeholder="Not used automatically" aria-label="Used for"
                options={purposes.map((p) => [p, PURPOSE_LABEL[p] || p])} />
            </Row>
          </div>

          <div className="space-y-2">
            <p className="text-sm font-bold">Preview</p>
            <div className="rounded-lg bg-[#efeae2] p-3 dark:bg-[#0b141a]">
              {t.header && <p className="mb-1 text-[13px] font-bold">{t.header}</p>}
              <TemplatePreview body={preview || 'Your message…'} buttons={t.buttons.filter((b) => b.trim())} className="text-[13px]" />
              {t.footer && <p className="mt-1 text-[11px] text-muted-foreground">{t.footer}</p>}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={!ready || create.isPending} onClick={() => create.mutate()}><PaperPlaneTilt size={14} /> {create.isPending ? 'Sending…' : 'Send to Meta for approval'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
