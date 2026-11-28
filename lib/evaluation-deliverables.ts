import { posix } from 'node:path';
import type { ActionRecord, Trace } from './types';
import { pageAddress } from './web-evidence';

interface ExpectedFile {
  path: string;
  agentSlug?: string;
  readBack?: boolean;
  contentPatterns?: string[];
  absentPatterns?: string[];
  csv?: {header: string[]; rows: string[][]};
}
export interface DeliverableChecks {
  answerPatterns?: string[];
  answerExcludes?: string[];
  files?: ExpectedFile[];
  pages?: {url: string; textPatterns?: string[]}[];
}

function matches(pattern: string, text: string) {
  return new RegExp(pattern, 'iu').test(text.normalize('NFKC'));
}
function contentErrors(label: string, text: string, required: string[] = [], forbidden: string[] = []) {
  const errors: string[] = [];
  for (const pattern of required) if (!matches(pattern, text)) errors.push(`${label} is missing required content (${pattern})`);
  for (const pattern of forbidden) if (matches(pattern, text)) errors.push(`${label} contains excluded content (${pattern})`);
  return errors;
}
function output(record: ActionRecord): Record<string, unknown> {
  const value = record.result?.output;
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
function confirmed(record: ActionRecord) {
  return record.state === 'completed' && record.result?.ok === true && !record.result.uncertain;
}
function samePath(actual: unknown, expected: string) {
  return typeof actual === 'string' && posix.normalize(actual) === posix.normalize(expected);
}
function fileText(value: unknown, encoding: unknown) {
  if (typeof value !== 'string') return null;
  return encoding === 'base64' ? Buffer.from(value, 'base64').toString('utf8') : value;
}
// Accept quoted fields, embedded commas/newlines, CRLF and a leading BOM.
// Compare the row multiset so sorting or quoting a valid export does not affect the score.
function csvRows(text: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false, closed = false;
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (source[i+1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (c === ',' || c === '\n') {
      row.push(field.trim()); field = ''; closed = false;
      if (c === '\n') { if (row.length > 1 || row[0] !== '') rows.push(row); row = []; }
    } else if (c === '"' && !field.trim() && !closed) { field = ''; quoted = true; }
    else if (c === '"' || (closed && c.trim())) return null;
    else field += c;
  }
  if (quoted) return null;
  row.push(field.trim());
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}
function checkFile(file: ExpectedFile, ordered: ActionRecord[]): string[] {
  const writes = ordered.filter(r => (!file.agentSlug || r.action.agentId.endsWith('-' + file.agentSlug))
    && ['file.write', 'file.delete'].includes(r.action.name) && r.state !== 'prepared'
    && samePath(output(r).path ?? r.action.args.path, file.path));
  const last = writes.at(-1);
  if (!last || last.action.name !== 'file.write' || !confirmed(last)) return [`No confirmed final write for ${file.path}`];
  const text = fileText(last.action.args.content, last.action.args.encoding);
  if (text === null) return [`No verifiable contents for ${file.path}`];
  if (file.readBack) {
    const read = ordered.slice(ordered.indexOf(last) + 1).some(r => {
      if (!confirmed(r)) return false;
      const sameFile = r.action.name === 'file.read' && r.action.agentId === last.action.agentId
        && samePath(output(r).path ?? r.action.args.path, file.path);
      const sameArtifact = r.action.name === 'artifact.read'
        && last.result?.artifactIds?.includes(String(r.action.args.artifactId));
      return (sameFile || sameArtifact) && fileText(output(r).content, output(r).encoding) === text;
    });
    if (!read) return [`No matching readback after writing ${file.path}`];
  }
  const errors = contentErrors(file.path, text, file.contentPatterns, file.absentPatterns);
  if (file.csv) {
    const rows = csvRows(text);
    if (!rows || JSON.stringify(rows[0]) !== JSON.stringify(file.csv.header)) errors.push(`CSV header or format mismatch in ${file.path}`);
    const sortedRows = (data: string[][]) => data.map(row => JSON.stringify(row)).sort();
    if (rows && JSON.stringify(sortedRows(rows.slice(1))) !== JSON.stringify(sortedRows(file.csv.rows)))
      errors.push(`CSV values, row count or duplicates do not match in ${file.path}`);
  }
  return errors;
}

export function checkDeliverables(checks: DeliverableChecks, answer: string, actions: ActionRecord[], events: Trace[]) {
  const errors = contentErrors('Final answer', answer, checks.answerPatterns, checks.answerExcludes);
  if (checks.files?.length) {
    const receiptOrder = new Map(events.filter(e => e.type === 'tool_result').map(e => [e.data.actionId, e.sequence]));
    const ordered = [...actions].sort((a, b) => {
      const left = receiptOrder.get(a.id), right = receiptOrder.get(b.id);
      return left !== undefined && right !== undefined ? left - right : a.createdAt.localeCompare(b.createdAt);
    });
    for (const file of checks.files) errors.push(...checkFile(file, ordered));
  }
  for (const page of checks.pages ?? []) {
    const found = actions.some(r => {
      if (!confirmed(r) || !['browser.open','browser.snapshot'].includes(r.action.name)) return false;
      const body = output(r);
      if (body.discoveryOnly === true || pageAddress(body.url) !== pageAddress(page.url)) return false;
      if (Number((body.navigation as {httpStatus?: number} | undefined)?.httpStatus ?? 0) >= 400) return false;
      const text = String(body.title ?? '') + '\n' + String(body.text ?? '');
      return Boolean(text.trim()) && (page.textPatterns ?? []).every(pattern => matches(pattern, text));
    });
    if (!found) errors.push(`No verified page read for ${page.url}`);
  }
  return errors;
}
