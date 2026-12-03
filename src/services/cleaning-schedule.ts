import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { SimpleMessage, WhatsAppBackend } from './backend.js';
import { log } from '../utils/logger.js';

type Window = { pin: string; start: number; end: number };
type ScheduleOptions = {group:string; unit:string; dbPath:string; mode:'preview'|'live'; seedFocus:string[]};
const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const zone = 'Asia/Kuala_Lumpur';
const POLL_MS = 30_000;
const MAX_AGE_MS = 15*60_000;
const REPLACEMENT_CONTEXT_MS = 3*60*60_000;
export function isReplacementRequest(body:string):boolean {
  const text=body.toLowerCase().replace(/[’]/g,"'").replace(/\s+/g,' ').trim();
  const access=/\b(?:pin|passcode|password|code|door\s*(?:lock|code)|access)\b/.test(text);
  const request=/\b(?:new|another|replacement|different|fresh|resend|re[- ]?generate|extend|renew|reset|expired|expire|invalid|wrong|not working|doesn't work|does not work|cannot open|can't open|can't enter|cannot enter|cannot unlock|can't unlock|unable to|won't work|already expired)\b/.test(text);
  const ask=/\b(?:please|can (?:you|u|we)|could (?:you|u)|need|send|give|generate|request)\b/.test(text);
  const arrival=/\b(?:late|arrived|here now|at the (?:unit|door|apartment)|reached|outside|on site)\b/.test(text);
  const lockedOut=/\b(?:can't|cannot|unable to|couldn't|could not|won't)\s+(?:get in|enter|open (?:the )?door|unlock)\b/.test(text);
  const resolved=/\b(?:now works|working now|got in|managed to (?:enter|open)|already inside|can enter now|opened successfully)\b/.test(text);
  return !resolved && ((access && request) || (access && arrival && ask) || lockedOut);
}
/** Look back only to the most recent earlier owner PIN, so one emergency
 * request cannot suppress future unprompted cleaning schedules. */
export function isRequestedReplacement(messages:SimpleMessage[],candidate:SimpleMessage,group:string):boolean {
  const at=candidate.timestamp;
  const prior=messages.filter(m=>m.chatId===group && m.type==='chat' &&
    Number.isFinite(m.timestamp) && m.timestamp<at && m.timestamp*1000>=at*1000-REPLACEMENT_CONTEXT_MS)
    .sort((a,b)=>b.timestamp-a.timestamp);
  // An exact reply to a recent cleaner request also works when several
  // intervening messages were exchanged.
  const quote=candidate.quotedMessage?.text;
  if(quote && isReplacementRequest(quote) &&
    prior.some(m=>!m.fromMe && m.body.trim()===quote.trim())) return true;
  for(const m of prior) {
    if(m.fromMe && parseIglooPin(m.body)) break;
    if(!m.fromMe && isReplacementRequest(m.body)) return true;
  }
  return false;
}

function parseStamp(value:string):number|null {
  const m=value.trim().match(/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})\s+\[(\d{1,2}):(\d{2})\s+(AM|PM)\]\s+UTC\+0?8(?::00)?$/i);
  if(!m) return null;
  const month=months.findIndex(v=>v.toLowerCase()===m[1]!.toLowerCase());
  const day=Number(m[2]),year=Number(m[3]),hour=Number(m[4]),minute=Number(m[5]);
  if(month<0||day<1||day>31||year<2024||year>2100||hour<1||hour>12||minute>59) return null;
  const local=Date.UTC(year,month,day,hour%12+(m[6]!.toUpperCase()==='PM'?12:0),minute);
  const date=new Date(local);
  if(date.getUTCDate()!==day||date.getUTCMonth()!==month) return null;
  return local-8*60*60_000;
}
export function parseIglooPin(body:string):Window|null {
  // Strictly match the original owner's Igloohome duration message, never an
  // already-formatted schedule, a quoted PIN, or a message from a cleaner.
  const m=body.trim().match(/^algoPIN(?:™)?\s*\[Duration\]:\s*\r?\n\s*(\d{4,10})\s*🔓?\s*\r?\n\s*Start:\s*\r?\n\s*([^\r\n]+)\s*\r?\n\s*End:\s*\r?\n\s*([^\r\n]+)\s*$/i);
  if(!m) return null;
  const start=parseStamp(m[2]!),end=parseStamp(m[3]!);
  if(start===null||end===null||end<=start) return null;
  return {pin:m[1]!,start,end};
}
function dateLabel(ms:number):string {
  return new Intl.DateTimeFormat('en-GB',{timeZone:zone,day:'numeric',month:'short'}).format(ms);
}
function timeLabel(ms:number):string {
  const f=new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'numeric',minute:'2-digit',hour12:true});
  return f.format(ms).replace(/:00(?=\s)/,'').replace(/\s+/g,' ').toLowerCase();
}
function period(start:number,end:number):string {
  const a=timeLabel(start),b=timeLabel(end),d=dateLabel(start);
  if(d!==dateLabel(end)) return d+', '+a+' – '+dateLabel(end)+', '+b;
  const left=a.slice(-2)===b.slice(-2)?a.replace(/\s+(am|pm)$/,''):a;
  return d+', '+left+'–'+b;
}
export function sanitizeFocus(items:string[]):string[] {
  return [...new Set(items.map(x=>x.replace(/https?:\/\/\S+/gi,'').replace(/\b\d{4,}\b/g,'[redacted]')
    .replace(/[\r\n\t]/g,' ').trim().slice(0,240)).filter(Boolean))].slice(0,20);
}
export function formatCleaningSchedule(window:Window,unit:string,cabinet:string,focus:string[]):string {
  const month=new Intl.DateTimeFormat('en-GB',{timeZone:zone,month:'short',year:'numeric'}).format(window.start).toUpperCase();
  const lines=['*'+month+'*','','*'+unit+'*',
    'Door lock: '+window.pin+' ('+period(window.start,window.end)+')',
    'Mailbox lock: —','Cabinet lock: '+(/^\d{3,10}$/.test(cabinet)?cabinet:'—'),'Parking: —','',
    '• Cleaning: '+dateLabel(window.start)+', '+timeLabel(window.start),
    '• Check-in: — / Check-out: —','',
    'Please follow the updated checklist I shared in this group. Once done, please send the photos here. Please don’t leave the apartment until I’ve checked the photos and confirmed you can go. Thank you 🙏'];
  const notes=sanitizeFocus(focus);
  if(notes.length) lines.push('','*Extra focus from the previous clean / outstanding items:*',...notes.map(x=>'• '+x));
  return lines.join('\n');
}
export function cleaningDbPath():string {
  return path.resolve(process.env.CLEANER_DB_PATH||path.join(process.env.BAILEYS_SESSION_DIR||process.cwd(),'cleaning-photo-monitor.sqlite'));
}
export function initFocusTable(db:Database.Database):void {
  db.exec('CREATE TABLE IF NOT EXISTS cleaning_focus (group_id TEXT PRIMARY KEY, notes TEXT NOT NULL)');
}
export function getCleaningFocus(db:Database.Database,group:string):string[] {
  initFocusTable(db);
  const row=db.prepare('SELECT notes FROM cleaning_focus WHERE group_id=?').get(group) as {notes:string}|undefined;
  if(!row) return [];
  try {const v=JSON.parse(row.notes);return Array.isArray(v)?sanitizeFocus(v.filter((x):x is string=>typeof x==='string')):[];}catch{return [];}
}
export function saveCleaningFocus(db:Database.Database,group:string,notes:string[]):void {
  initFocusTable(db);
  db.prepare('INSERT INTO cleaning_focus(group_id,notes) VALUES (?,?) ON CONFLICT(group_id) DO UPDATE SET notes=excluded.notes')
    .run(group,JSON.stringify(sanitizeFocus(notes)));
}
export function combineFocus(prior:string[],resolved:string[],newIssues:string[]):string[] {
  const cleared=new Set(resolved);
  return sanitizeFocus([...prior.filter(note=>!cleared.has(note)),...newIssues]);
}
function lastCabinet(messages:SimpleMessage[],group:string,unit:string,at:number):string {
  // A cabinet code is only reused from the owner's prior unit-specific message
  // within the exact same chat. No guest access codes or booking dates are copied.
  for(const m of messages.filter(m=>m.fromMe&&m.chatId===group&&m.timestamp<=at)
    .sort((a,b)=>b.timestamp-a.timestamp)) {
    if(!m.body.split(/\r?\n/).some(line=>line.trim()==='*'+unit+'*')) continue;
    const match=m.body.match(/^Cabinet lock:\s*(\d{3,10})\s*$/mi);
    if(match) return match[1]!;
  }
  return '';
}
export class CleaningScheduleMonitor {
  private db:Database.Database;
  private timer?:NodeJS.Timeout;
  private stopped=false;
  private running=false;
  private activatedAt:number;
  private count=0;
  private replacementCount=0;
  constructor(private readonly backend:WhatsAppBackend,private readonly opts:ScheduleOptions){
    mkdirSync(path.dirname(opts.dbPath),{recursive:true,mode:0o700});
    this.db=new Database(opts.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec('CREATE TABLE IF NOT EXISTS cleaning_schedule_seen (id TEXT PRIMARY KEY, state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS cleaning_schedule_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    initFocusTable(this.db);
    const key='activated:'+opts.group+':'+opts.mode;
    this.db.prepare('INSERT OR IGNORE INTO cleaning_schedule_state VALUES (?,?)').run(key,String(Date.now()));
    const row=this.db.prepare('SELECT value FROM cleaning_schedule_state WHERE key=?').get(key) as {value:string};
    this.activatedAt=Number(row.value);
    this.db.prepare('INSERT OR IGNORE INTO cleaning_focus VALUES (?,?)').run(opts.group,JSON.stringify(sanitizeFocus(opts.seedFocus)));
  }
  start():void {
    if(this.timer||this.stopped)return;
    this.timer=setInterval(()=>{void this.sweep();},POLL_MS);
    this.timer.unref?.();
    log.info('Cleaning PIN formatter started ('+this.opts.mode+')');
  }
  stop():void {
    this.stopped=true;
    if(this.timer) clearInterval(this.timer);
    if(!this.running)this.db.close();
  }
  status(){return {mode:this.opts.mode,formatted:this.count,replacementsSkipped:this.replacementCount,running:!this.stopped};}
  private async sweep():Promise<void>{
    if(this.running||this.stopped||!this.backend.isAuthenticated())return;
    this.running=true;
    try{
      const messages=await this.backend.getMessages(this.opts.group,150);
      const now=Date.now();
      for(const m of messages.sort((a,b)=>a.timestamp-b.timestamp)){
        if(this.stopped)break;
        if(!m.fromMe||m.chatId!==this.opts.group||m.type!=='chat'||!Number.isFinite(m.timestamp)||
          m.timestamp*1000<Math.max(this.activatedAt-1000,now-MAX_AGE_MS)||m.timestamp*1000>now+60_000) continue;
        const window=parseIglooPin(m.body);
        if(!window||window.end<=now)continue;
        // Hash the WhatsApp content rather than its backend-dependent ID, to
        // deduplicate the two Baileys aliases of the same outgoing message.
        const id=createHash('sha256').update([this.opts.group,this.opts.mode,window.pin,window.start,window.end].join('|')).digest('hex');
        const claim=this.db.prepare("INSERT OR IGNORE INTO cleaning_schedule_seen VALUES (?, 'claimed')").run(id);
        if(!claim.changes)continue;
        if(isRequestedReplacement(messages,m,this.opts.group)){
          this.db.prepare("UPDATE cleaning_schedule_seen SET state='replacement_skipped' WHERE id=?").run(id);
          this.replacementCount++;
          continue;
        }
        try{
          if(this.opts.mode==='live'){
            const cabinet=lastCabinet(messages,this.opts.group,this.opts.unit,m.timestamp);
            const text=formatCleaningSchedule(window,this.opts.unit,cabinet,getCleaningFocus(this.db,this.opts.group));
            await this.backend.sendMessage(this.opts.group,text);
          }
          this.db.prepare("UPDATE cleaning_schedule_seen SET state='sent' WHERE id=?").run(id);
          this.count++;
        }catch{
          // Do not resend blindly after an ambiguous WhatsApp send failure.
          this.db.prepare("UPDATE cleaning_schedule_seen SET state='failed' WHERE id=?").run(id);
          log.warn('Cleaning PIN formatter: send failed; manual check required');
        }
      }
    }catch{log.warn('Cleaning PIN formatter: group sweep failed');}
    finally{this.running=false;if(this.stopped)this.db.close();}
  }
}
export function cleaningScheduleFromEnv(backend:WhatsAppBackend):CleaningScheduleMonitor|undefined{
  if(process.env.CLEANER_PIN_FORMAT_ENABLED!=='true')return undefined;
  const group=process.env.CLEANER_GROUP_JID||'',unit=process.env.CLEANER_UNIT_LABEL||'';
  if(!/^[0-9-]+@g\.us$/.test(group)||!/^[A-Za-z0-9-]{2,25}$/.test(unit)){
    log.warn('Cleaning PIN formatter disabled: missing group or unit configuration');return undefined;
  }
  let seedFocus:string[]=[];
  try{const v=JSON.parse(process.env.CLEANER_INITIAL_FOCUS||'[]');if(Array.isArray(v))seedFocus=v.filter((x):x is string=>typeof x==='string');}catch{/* safe empty seed */}
  return new CleaningScheduleMonitor(backend,{group,unit,dbPath:cleaningDbPath(),seedFocus,
    mode:process.env.CLEANER_PIN_FORMAT_MODE==='live'?'live':'preview'});
}
