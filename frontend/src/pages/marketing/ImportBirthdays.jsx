// Birthdays → Import: an Excel (.xlsx) or CSV file with name, phone and date of birth. The file is read
// here in the browser; the columns are found by their headings (and can be changed), then the rows go
// to the server, which adds the customers and birthdays.
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { FileXls, UploadSimple, WarningCircle, CheckCircle } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, errorMessage } from '@/lib/api';

const FIELDS = [
  ['name', 'Name', /name|customer|child|baby|kid/i],
  ['phone', 'Phone', /phone|mobile|whats ?app|number|contact|cell/i],
  ['dob', 'Date of birth', /dob|d\.o\.b|birth|b'?day|date/i],
];
const pad = (n) => String(n).padStart(2, '0');

/** A cell as text the server understands: Excel dates → YYYY-MM-DD. */
function cellText(v, field) {
  if (v == null) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  if (typeof v === 'number') {
    // a date typed as a plain Excel serial number (days since 30 Dec 1899)
    if (field === 'dob' && v > 1 && v < 80000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86_400_000);
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    }
    return Number.isInteger(v) ? String(v) : String(v);
  }
  return String(v).trim();
}

/** Simple CSV (quoted fields, commas or semicolons). */
function parseCsv(text) {
  const sep = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cur); cur = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

async function readFile(file) {
  if (/\.csv$/i.test(file.name)) return parseCsv(await file.text());
  if (!/\.xlsx$/i.test(file.name)) throw new Error('Use an Excel .xlsx file (in Excel: File → Save As → Excel Workbook) or a .csv file');
  const { readSheet } = await import('read-excel-file/browser');
  return readSheet(file);
}

/** Header row (the first with a recognisable heading) and the column of each field. */
function detect(grid) {
  const rows = grid.filter((r) => r && r.some((c) => c != null && String(c).trim() !== ''));
  const hi = rows.slice(0, 10).findIndex((r) => r.filter((c) => typeof c === 'string' && FIELDS.some(([, , re]) => re.test(c))).length >= 2);
  const header = hi >= 0 ? rows[hi] : null;
  const width = Math.max(...rows.map((r) => r.length));
  const cols = {};
  if (header) {
    for (const [k, , re] of FIELDS) {
      const i = header.findIndex((c, j) => typeof c === 'string' && re.test(c) && !Object.values(cols).includes(j));
      cols[k] = i >= 0 ? i : null;
    }
    // "date" may also match a "Date added" column: prefer one that says birth / dob
    const dobBest = header.findIndex((c) => typeof c === 'string' && /dob|birth|b'?day/i.test(c));
    if (dobBest >= 0) cols.dob = dobBest;
  } else {
    // no headings: phone = mostly 10+ digits, dob = dates, name = the remaining text column
    const sample = rows.slice(0, 20);
    const score = (j, test) => sample.filter((r) => test(r[j])).length;
    const idx = [...Array(width).keys()];
    cols.phone = idx.sort((a, b) => score(b, (v) => /\d{10}/.test(String(v ?? '').replace(/\D/g, ''))) - score(a, (v) => /\d{10}/.test(String(v ?? '').replace(/\D/g, ''))))[0] ?? null;
    cols.dob = [...Array(width).keys()].filter((j) => j !== cols.phone).sort((a, b) => score(b, (v) => v instanceof Date || /\d{1,4}[-/.]\d{1,2}/.test(String(v ?? ''))) - score(a, (v) => v instanceof Date || /\d{1,4}[-/.]\d{1,2}/.test(String(v ?? ''))))[0] ?? null;
    cols.name = [...Array(width).keys()].find((j) => j !== cols.phone && j !== cols.dob) ?? null;
  }
  const headings = [...Array(width).keys()].map((j) => (header && header[j] != null && String(header[j]).trim() ? String(header[j]).trim() : `Column ${String.fromCharCode(65 + (j % 26))}`));
  return { rows: header ? rows.slice(hi + 1) : rows, firstRow: header ? grid.indexOf(header) + 2 : 1, headings, cols };
}

export default function ImportBirthdays({ onClose }) {
  const qc = useQueryClient();
  const [file, setFile] = useState(null);
  const [sheet, setSheet] = useState(null);   // { rows, headings, cols, firstRow }
  const [result, setResult] = useState(null);
  const [reading, setReading] = useState(false);

  const pick = async (f) => {
    if (!f) return;
    setFile(f); setResult(null); setSheet(null); setReading(true);
    try {
      const grid = await readFile(f);
      const s = detect(grid);
      if (!s.rows.length) throw new Error('The file has no rows');
      setSheet(s);
    } catch (e) { toast.error(e.message || 'Could not read the file'); setFile(null); } finally { setReading(false); }
  };

  const mapped = sheet ? sheet.rows.map((r, i) => ({
    row: sheet.firstRow + i,
    name: sheet.cols.name != null ? cellText(r[sheet.cols.name], 'name') : '',
    phone: sheet.cols.phone != null ? cellText(r[sheet.cols.phone], 'phone') : '',
    dob: sheet.cols.dob != null ? cellText(r[sheet.cols.dob], 'dob') : '',
  })).filter((r) => r.name || r.phone || r.dob) : [];

  const run = useMutation({
    mutationFn: async () => (await api.post('/birthdays/import', { file_name: file.name, rows: mapped })).data,
    onSuccess: (r) => { setResult(r); qc.invalidateQueries({ queryKey: ['birthdays'] }); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const ready = sheet && sheet.cols.phone != null && sheet.cols.dob != null && mapped.length > 0 && mapped.length <= 5000;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FileXls size={20} /> Import birthdays</DialogTitle>
          <DialogDescription>
            An Excel (.xlsx) or CSV file with the name, phone number and date of birth. Dates like 15/08/2023, 2023-08-15 or 15 Aug 2023 all work (day first).
            Birthdays already saved are skipped. The birthday messages then go out on their days, like for enquiries.
          </DialogDescription>
        </DialogHeader>

        {!result && (
          <label className="flex cursor-pointer flex-col items-center gap-1 rounded-lg border-2 border-dashed p-5 text-center text-sm hover:bg-muted/50">
            <UploadSimple size={24} className="text-primary" />
            <span className="font-bold">{reading ? 'Reading…' : file ? file.name : 'Choose a file'}</span>
            <span className="text-xs text-muted-foreground">.xlsx or .csv, up to 5,000 rows</span>
            <input type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" className="sr-only"
              onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} aria-label="Spreadsheet file" />
          </label>
        )}

        {sheet && !result && (
          <div className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-3">
              {FIELDS.map(([k, label]) => (
                <div key={k}>
                  <p className="mb-1 text-xs font-bold text-muted-foreground">{label} column{k === 'name' ? ' (optional)' : ''}</p>
                  <NativeSelect value={sheet.cols[k] == null ? '' : String(sheet.cols[k])} placeholder="— none —" aria-label={`${label} column`}
                    onChange={(v) => setSheet({ ...sheet, cols: { ...sheet.cols, [k]: v === '' || v == null ? null : Number(v) } })}
                    options={[...(k === 'name' ? [['', '— none —']] : []), ...sheet.headings.map((h, j) => [String(j), h])]} />
                </div>
              ))}
            </div>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-muted/60 text-left text-xs text-muted-foreground"><tr><th className="p-2">Row</th><th className="p-2">Name</th><th className="p-2">Phone</th><th className="p-2">Date of birth</th></tr></thead>
                <tbody>
                  {mapped.slice(0, 6).map((r) => (
                    <tr key={r.row} className="border-t"><td className="p-2 text-muted-foreground">{r.row}</td><td className="p-2">{r.name || '—'}</td><td className="p-2">{r.phone || '—'}</td><td className="p-2">{r.dob || '—'}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-sm text-muted-foreground">
              {mapped.length} row{mapped.length === 1 ? '' : 's'} found{mapped.length > 6 ? ' (first 6 shown)' : ''}.
              {mapped.length > 5000 && <b className="text-destructive"> Too many: split the file into parts of 5,000 rows.</b>}
              {(sheet.cols.phone == null || sheet.cols.dob == null) && <b className="text-destructive"> Choose the phone and date of birth columns.</b>}
            </p>
          </div>
        )}

        {result && (
          <div className="space-y-2 text-sm">
            <p className="flex items-center gap-2 font-bold"><CheckCircle size={18} className="text-emerald-600" />
              {result.added} birthday{result.added === 1 ? '' : 's'} added{result.existing ? `, ${result.existing} already saved` : ''}{result.skipped.length ? `, ${result.skipped.length} skipped` : ''}.</p>
            {result.skipped.length > 0 && (
              <div className="max-h-48 overflow-y-auto rounded-lg border p-2">
                {result.skipped.slice(0, 200).map((s) => (
                  <p key={s.row} className="flex gap-1.5 py-0.5"><WarningCircle size={15} className="mt-0.5 shrink-0 text-amber-600" /> Row {s.row}: {s.reason}</p>
                ))}
              </div>
            )}
            <p className="text-muted-foreground">They now show under Upcoming. The birthday messages go out when they are switched on above, with a template chosen for each message.</p>
          </div>
        )}

        <DialogFooter>
          {result ? <Button onClick={onClose}>Done</Button> : (
            <>
              <Button variant="ghost" onClick={onClose}>Cancel</Button>
              <Button disabled={!ready || run.isPending} onClick={() => run.mutate()}>
                <UploadSimple size={14} /> {run.isPending ? 'Importing…' : `Import ${mapped.length || ''} row${mapped.length === 1 ? '' : 's'}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
