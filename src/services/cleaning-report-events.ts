import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SimpleMessage } from './backend.js';

export const REPORT_GROUP = '120363145404493577@g.us';
export const REPORT_QUIET_MS = 90_000;
const LOOKBACK_MS = 14 * 24 * 60 * 60_000;
const SESSION_GAP_MS = 6 * 60 * 60_000;
const RECENT_WINDOW = 900;
type Stage = 'unknown' | 'before' | 'stock' | 'after';
type Answer = (body: string) => 'proceed' | 'no' | null;
type Evidence = { messageId: string; key: string; stage: Stage; timestamp: number };
export type ReportCandidate = {
  sessionId: string; startedAt: number; revision: string;
  lastMessageId: string; questionId: string | null; confirmationId: string | null;
  photos: Evidence[]; noteIds: string[]; readyAt: number; eligible: boolean;
};
type Session = {
  sessionId: string; startedAt: number; latest: number; stage: Stage;
  photos: Evidence[]; notes: string[]; lastMessageId: string;
  questionId: string | null; confirmationId: string | null;
  confirmedAt: number; lastPhotoAt: number;
};

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function canonical(m: SimpleMessage): string {
  // Baileys can expose the same message with and without a participant suffix.
  // Never derive an identity from a message body or an access code.
  if (m.id.startsWith('b1:')) {
    try {
      const key = JSON.parse(Buffer.from(m.id.slice(3), 'base64url').toString('utf8')) as { id?: string; fromMe?: boolean };
      if (key.id) return (key.fromMe ? 'self:' : 'peer:') + key.id;
    } catch { /* opaque backend-specific ID */ }
  }
  return m.id;
}
function dedup(messages: SimpleMessage[]): SimpleMessage[] {
  const identities = new Map<string, SimpleMessage>();
  for (const m of messages) {
    if (m.chatId !== REPORT_GROUP || !m.id || !Number.isFinite(m.timestamp)) continue;
    const k = canonical(m), previous = identities.get(k);
    if (!previous || (!previous.senderParticipant && m.senderParticipant)) identities.set(k, m);
  }
  const media = new Map<string, SimpleMessage>();
  for (const m of identities.values()) {
    // A media key is used only for in-memory duplicate detection, never persisted.
    const k = m.type === 'image' && m.mediaKey ? 'media:' + hash(m.mediaKey) : 'id:' + canonical(m);
    const previous = media.get(k);
    if (!previous || (!previous.senderParticipant && m.senderParticipant)) media.set(k, m);
  }
  // Existing store supplies chronological messages. Stable sort preserves
  // ordering within a WhatsApp album or multiple messages in the same second.
  return [...media.values()].sort((a,b) => a.timestamp - b.timestamp);
}
function marker(body: string): Stage {
  if (/^\s*(?:pre[- ]?clean(?:ing)?|before(?:\s+clean(?:ing)?|\s+photos?)?)(?:\s*(?:[:.!-]|\r?\n)|\s*$)/i.test(body)) return 'before';
  if (/^\s*(?:post[- ]?clean(?:ing)?|after(?:\s+clean(?:ing)?|\s+photos?)?)(?:\s+done)?(?:\s*(?:[:.!-]|\r?\n)|\s*$)/i.test(body)) return 'after';
  if (/^\s*(?:stock[- ]?take|stock check|inventory)(?:\s*(?:[:.!-]|\r?\n)|\s*$)/i.test(body)) return 'stock';
  return 'unknown';
}
function credentialMessage(body: string): boolean {
  return /\b(?:pin|passcode|password|credential|(?:door|entry|access|lock|key)\s+(?:code|pin))\b/i.test(body);
}
function accessMarker(body: string): boolean {
  // Recognition only; do not extract, hash, persist, or log the code itself.
  return credentialMessage(body) && /\d/.test(body) && !/\b(?:password|credential)\b/i.test(body);
}
function arrival(body: string): boolean {
  return /^\s*(?:(?:we|i)(?:['’]ve| have)?\s+|(?:the\s+)?team\s+)?(?:just\s+)?(?:arrived|reached(?:\s+the\s+unit)?|at\s+(?:the\s+)?unit|starting\s+(?:the\s+)?clean(?:ing)?|start\s+cleaning)\b/i.test(body);
}
function correctedAccess(body: string): boolean {
  return /\b(?:correct(?:ed|ion)?|wrong|instead|updated|sorry|changed?|replacement)\b/i.test(body);
}
function isQuestion(body: string, question: string): boolean {
  return body.trim().replace(/\s+/g,' ').toLowerCase() === question.trim().replace(/\s+/g,' ').toLowerCase();
}
function isCleaner(m: SimpleMessage, senders: Set<string>): boolean {
  return !m.fromMe && [m.from,m.senderParticipant,m.senderAlt].some(x => !!x && senders.has(x));
}

/** Read-only replay. Returns metadata only, not WhatsApp text, codes or images. */
export function collectReportCandidates(messages: SimpleMessage[], senders: Set<string>,
  now: number, question: string, answer: Answer): ReportCandidate[] {
  const out: ReportCandidate[] = [];
  let current: Session | undefined;
  function finish() {
    if (!current) return;
    const s = current;
    if (!s.photos.length) return;
    const eligible = !!s.questionId && !!s.confirmationId && s.photos.some(p => p.stage === 'after');
    out.push({
      sessionId:s.sessionId, startedAt:s.startedAt,
      revision:hash(JSON.stringify(s.photos.map(p => [p.key,p.stage]))),
      lastMessageId:s.lastMessageId, questionId:s.questionId, confirmationId:s.confirmationId,
      photos:s.photos, noteIds:s.notes, readyAt:Math.max(s.lastPhotoAt,s.confirmedAt,s.latest)+REPORT_QUIET_MS,
      eligible,
    });
  }
  for (const m of dedup(messages)) {
    const t = m.timestamp * 1000;
    if (t < now - LOOKBACK_MS || t > now + 60_000) continue;
    const cleaner = isCleaner(m, senders);
    const body = m.body || '';
    const phase = marker(body);
    const access = m.type === 'chat' && accessMarker(body);
    const pre = phase === 'before' && (cleaner || m.fromMe);
    const arrived = cleaner && m.type === 'chat' && arrival(body);
    const start = access || pre || arrived;
    if (start) {
      // Corrected PINs in an active clean are not a second cleaning session.
      const hadAfter = current?.photos.some(p => p.stage === 'after') ?? false;
      const newClean = !current || (t-current.latest > SESSION_GAP_MS && !correctedAccess(body))
        || (hadAfter && (pre || arrived))
        || (hadAfter && !!current.confirmationId && access && !correctedAccess(body)
          && t-current.latest > REPORT_QUIET_MS);
      if (newClean) {
        finish();
        current = {sessionId:hash(canonical(m)+'|'+String(t)).slice(0,32),
          startedAt:t,latest:t,stage:'unknown',photos:[],notes:[],lastMessageId:m.id,
          questionId:null,confirmationId:null,confirmedAt:0,lastPhotoAt:0};
      }
      if (current && pre && current.stage !== 'after') current.stage='before';
    }
    if (!current) continue; // Do not infer completion from an orphan photo window.
    const s = current;
    if (access) {
      s.latest=Math.max(s.latest,t);
      continue;
    }
    if (credentialMessage(body)) continue;
    if (phase !== 'unknown' && (cleaner || m.fromMe)) {
      s.stage=phase;s.latest=Math.max(s.latest,t);s.lastMessageId=m.id;
    }
    if (m.fromMe && m.type === 'chat' && isQuestion(body,question)) {
      if (!s.confirmationId) s.questionId=m.id;
      s.latest=Math.max(s.latest,t);s.lastMessageId=m.id;
      continue;
    }
    if (!cleaner) continue;
    if (m.type === 'image' && m.hasMedia) {
      // A caption or explicit phase marker determines stage. Unlabelled
      // photos before an AFTER marker remain unverified, never assumed AFTER.
      const key=canonical(m);
      s.photos.push({messageId:m.id,key,stage:s.stage,timestamp:t});
      s.lastPhotoAt=Math.max(s.lastPhotoAt,t);
      s.latest=Math.max(s.latest,t);s.lastMessageId=m.id;
      continue;
    }
    if (m.type !== 'chat' || !body.trim()) continue;
    s.notes.push(m.id);
    s.latest=Math.max(s.latest,t);s.lastMessageId=m.id;
    if (s.questionId && phase==='unknown' && !arrived && s.stage==='after') {
      const response=answer(body);
      if (response==='no') {s.confirmationId=null;s.confirmedAt=0;}
      else if (response==='proceed' && !s.confirmationId) {
        s.confirmationId=m.id;s.confirmedAt=t;
      }
    }
  }
  finish();
  return out;
}

/**
 * Durable metadata outbox. Only the existing N1106 monitor's recovery sweep
 * invokes this; there is no separate report timer, vision call, Sheets write,
 * message send, or polling report job. The consumer must re-read the approved
 * PDF, live workbook and current evidence, check Read Me, and verify both
 * outputs before acknowledging. This queue is not proof of report completion.
 */
export class CleaningReportEvents {
  private snapshot = '';
  private candidates: ReportCandidate[] = [];
  constructor(private readonly db: Database.Database, private readonly senders: Set<string>,
    private readonly question: string, private readonly answer: Answer) {
    db.exec("CREATE TABLE IF NOT EXISTS n1106_report_events (session_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, revision TEXT NOT NULL, evidence_json TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  }
  async observe(recent: SimpleMessage[], loadHistory: (limit:number)=>Promise<SimpleMessage[]>, now=Date.now()):Promise<void> {
    const next=hash(JSON.stringify(dedup(recent).map(m => [canonical(m),m.timestamp,m.type,m.hasMedia,
      marker(m.body||''),credentialMessage(m.body||''),isQuestion(m.body||'',this.question),
      m.type==='chat'&&!credentialMessage(m.body||'')?this.answer(m.body||''):null])));
    if (next!==this.snapshot) {
      // Reconstruct from a sufficiently broad bounded local history after
      // each change or restart; no evidence or message bodies are retained.
      const messages=await loadHistory(RECENT_WINDOW);
      this.candidates=collectReportCandidates(messages,this.senders,now,this.question,this.answer);
      this.snapshot=next;
    }
    const hold=this.db.prepare("UPDATE n1106_report_events SET state='waiting',updated_at=? WHERE session_id=? AND state='awaiting_report_worker' AND (revision<>? OR ?=0)");
    const upsert=this.db.prepare("INSERT INTO n1106_report_events(session_id,started_at,revision,evidence_json,state,updated_at) VALUES (?,?,?,?,'awaiting_report_worker',?) ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,evidence_json=excluded.evidence_json,state=excluded.state,updated_at=excluded.updated_at WHERE n1106_report_events.revision<>excluded.revision OR n1106_report_events.state='waiting'");
    this.db.transaction(()=>{
      for (const candidate of this.candidates) {
        if (!candidate.eligible || candidate.readyAt>now) {
          hold.run(now,candidate.sessionId,candidate.revision,candidate.eligible?1:0);
          continue;
        }
        // Identical session/revision replays are a no-op. Correction photos
        // replace the queued revision, not the session or its stocktake.
        const evidence={lastMessageId:candidate.lastMessageId,questionId:candidate.questionId,
          confirmationId:candidate.confirmationId,photos:candidate.photos.map(({key,...p})=>p),
          noteIds:candidate.noteIds};
        upsert.run(candidate.sessionId,candidate.startedAt,candidate.revision,JSON.stringify(evidence),now);
      }
    })();
  }
  status(): { pending: number; waiting: number; workerConfigured: false } {
    const rows=this.db.prepare("SELECT state, COUNT(*) AS count FROM n1106_report_events GROUP BY state").all() as {state:string;count:number}[];
    return {pending:rows.find(x=>x.state==='awaiting_report_worker')?.count??0,
      waiting:rows.find(x=>x.state==='waiting')?.count??0,workerConfigured:false};
  }
}
