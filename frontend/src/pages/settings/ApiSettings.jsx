// Settings → API: keys for /api/v1 (create, copy once, revoke) and how to call it.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Check, Copy, Key, Plus, Trash, Code } from '@phosphor-icons/react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, apiUrl, errorMessage } from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';

const BASE = new URL(apiUrl('/v1'), window.location.origin).href;
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');

function CopyButton({ text, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  return (
    <Button type="button" size="sm" variant="outline" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { toast.error('Copy failed: select the text and copy it'); }
    }}>
      {done ? <Check size={14} /> : <Copy size={14} />} {done ? 'Copied' : label}
    </Button>
  );
}

function Snippet({ title, children }) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="text-sm font-bold">{title}</p>
        <CopyButton text={children} />
      </div>
      <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed"><code>{children}</code></pre>
    </div>
  );
}

export default function ApiSettings() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState(null);   // { name, secret } shown once
  const enabled = can('settings:write');
  const { data } = useQuery({ queryKey: ['api-keys'], queryFn: async () => (await api.get('/settings/api-keys')).data.keys, enabled });

  const create = useMutation({
    mutationFn: async () => (await api.post('/settings/api-keys', { name: name.trim() })).data,
    onSuccess: (d) => { setFresh({ name: d.key.name, secret: d.secret }); setName(''); qc.invalidateQueries({ queryKey: ['api-keys'] }); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const revoke = useMutation({
    mutationFn: async (id) => (await api.delete(`/settings/api-keys/${id}`)).data,
    onSuccess: () => { toast.success('Key revoked: it stops working now'); qc.invalidateQueries({ queryKey: ['api-keys'] }); },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (!enabled) return <p className="text-sm text-muted-foreground">Only the owner or an admin can manage API keys.</p>;
  const keys = data || [];
  const sample = 'bbk_your_key_here';

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Key size={18} /> API keys</CardTitle>
          <CardDescription>
            Let your website, CRM or other tools send WhatsApp templates and messages from your number. Keep keys secret: anyone with a key can message your customers.
            Use them only from a server, never in a web page or app.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Key name, e.g. Website or Zoho CRM" className="max-w-xs" aria-label="Key name" />
            <Button type="submit" disabled={!name.trim() || create.isPending}><Plus size={14} /> Create key</Button>
          </form>

          {keys.length === 0 ? <p className="text-sm text-muted-foreground">No keys yet.</p> : (
            <div className="divide-y rounded-lg border">
              {keys.map((k) => (
                <div key={k.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="font-bold">{k.name} {k.revoked_at && <span className="ml-1 rounded bg-muted px-1.5 py-0.5 text-[11px] font-bold text-muted-foreground">Revoked</span>}</p>
                    <p className="text-xs text-muted-foreground">
                      <code>{k.key_prefix}…</code> · created {when(k.created_at)}{k.created_by_name ? ` by ${k.created_by_name}` : ''} · last used {when(k.last_used_at)}
                      {k.revoked_at ? ` · revoked ${when(k.revoked_at)}${k.revoked_by_name ? ` by ${k.revoked_by_name}` : ''}` : ''}
                    </p>
                  </div>
                  {!k.revoked_at && (
                    <Button size="sm" variant="ghost" className="text-destructive" disabled={revoke.isPending}
                      onClick={() => window.confirm(`Revoke "${k.name}"? Anything using it stops working at once.`) && revoke.mutate(k.id)}>
                      <Trash size={14} /> Revoke
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Code size={18} /> How to use the API</CardTitle>
          <CardDescription>
            Base URL <code className="rounded bg-muted px-1">{BASE}</code>. Send the key in the header <code className="rounded bg-muted px-1">Authorization: Bearer &lt;key&gt;</code>.
            Messages appear in the Inbox labelled “API”, with delivery ticks.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <Snippet title="Send a template (works any time)">{`curl -X POST ${BASE}/messages/template \\
  -H "Authorization: Bearer ${sample}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "to": "919876543210",
    "template": "bb_booking_confirmed",
    "variables": ["Kavya", "20 Dec 2026"],
    "name": "Kavya Rao",
    "reference": "order-1042"
  }'`}</Snippet>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li><b>to</b>: the customer's WhatsApp number with country code (a 10-digit Indian number also works).</li>
            <li><b>variables</b>: the values for {'{{1}}'}, {'{{2}}'}… in order (or {'{"1": "Kavya"}'}). Leave it out to fill them the way the template is set up in Templates (customer name, business name).</li>
            <li><b>name</b> (optional): saved as the customer's name if they are new. <b>reference</b> (optional): your own id, returned with the status.</li>
            <li><b>language</b> (optional): e.g. en, when a template exists in more than one language.</li>
            <li>Only templates approved by Meta can be sent. Marketing templates are not sent to customers who replied STOP.</li>
          </ul>

          <Snippet title="Send a text (only within 24 hours of the customer's last message)">{`curl -X POST ${BASE}/messages/text \\
  -H "Authorization: Bearer ${sample}" \\
  -H "Content-Type: application/json" \\
  -d '{ "to": "919876543210", "text": "Your decorator is on the way 🎈" }'`}</Snippet>

          <Snippet title="Check a message's status (queued → sent → delivered → read, or failed)">{`curl ${BASE}/messages/MESSAGE_ID \\
  -H "Authorization: Bearer ${sample}"`}</Snippet>

          <Snippet title="List your approved templates and their variables">{`curl ${BASE}/templates \\
  -H "Authorization: Bearer ${sample}"`}</Snippet>

          <Snippet title="Check a key works">{`curl ${BASE}/account \\
  -H "Authorization: Bearer ${sample}"`}</Snippet>

          <div className="text-sm text-muted-foreground">
            <p className="font-bold text-foreground">Answers</p>
            <ul className="list-disc space-y-1 pl-5">
              <li><b>202</b>: accepted and queued; the reply has <code>message.id</code> and the filled-in <code>preview</code>.</li>
              <li><b>400</b>: something is missing or wrong (the error says what, e.g. the number of variables).</li>
              <li><b>401</b>: no key, wrong key or revoked key. <b>404</b>: unknown template or message.</li>
              <li><b>409</b>: not allowed right now; <code>details.code</code> is <code>outside_24h_window</code>, <code>opted_out</code>, <code>template_not_approved</code> or <code>number_disconnected</code>.</li>
              <li><b>429</b>: more than 120 requests a minute with one key.</li>
            </ul>
          </div>
        </CardContent>
      </Card>

      {fresh && (
        <Dialog open onOpenChange={(o) => !o && setFresh(null)}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Your new key: {fresh.name}</DialogTitle>
              <DialogDescription>Copy it now and keep it somewhere safe. For your security it won't be shown again; if it's lost, revoke it and create a new one.</DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-md bg-muted p-2 text-xs">{fresh.secret}</code>
              <CopyButton text={fresh.secret} />
            </div>
            <DialogFooter><Button onClick={() => setFresh(null)}>I've copied it</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
