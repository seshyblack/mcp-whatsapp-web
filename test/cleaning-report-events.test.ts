import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { SimpleMessage } from '../src/services/backend.js';
import { CleaningReportEvents, collectReportCandidates, REPORT_GROUP, REPORT_QUIET_MS } from '../src/services/cleaning-report-events.js';
import { SOP_CONFIRMATION_QUESTION, sopAnswer } from '../src/services/cleaning-photo-monitor.js';

const start = Date.UTC(2026,11,4,0,0,0);
const cleaner='test-cleaner@lid';
const senders=new Set([cleaner]);
function message(id:string, offset:number, body:string, opts:Partial<SimpleMessage>={}): SimpleMessage {
  return {id,chatId:REPORT_GROUP,body,from:cleaner,to:REPORT_GROUP,timestamp:(start+offset*1000)/1000,fromMe:false,hasMedia:false,type:'chat',...opts};
}
const img=(id:string,t:number,stage='')=>message(id,t,stage,{type:'image',hasMedia:true,mediaKey:'fixture-'+id});
const sample=()=>[
  message('access',0,'Access PIN [number redacted] 1'),
  message('correction',15,'Corrected PIN [number redacted] 2'),
  message('pre',25,'Pre cleaning\n4/12/26'),
  img('pre-photo',30),message('post',600,'Post cleaning\n4/12/26'),
  img('post-photo',610),message('question',620,SOP_CONFIRMATION_QUESTION,{fromMe:true}),
  message('yes',625,'Yes, but exhaust fan is faulty'),
];
const candidates=(m:SimpleMessage[],now=start+900_000)=>collectReportCandidates(m,senders,now,SOP_CONFIRMATION_QUESTION,sopAnswer);
describe('N1106 report completion events (no messages, photos or credentials sent)',()=>{
  it('coalesces PIN corrections into one session and waits for settled AFTER photos and permission',()=>{
    const m=sample();const result=candidates(m);expect(result).toHaveLength(1);
    expect(result[0].eligible).toBe(true);
    expect(result[0].readyAt).toBe(start+625_000+REPORT_QUIET_MS);
    expect(result[0].photos.map(p=>p.stage)).toEqual(['before','after']);
    expect(JSON.stringify(result)).not.toContain('PIN');
    expect(JSON.stringify(result)).not.toContain('exhaust fan');
  });
  it('does not mark a session ready without AFTER evidence or after an explicit no',()=>{
    const m=sample();expect(candidates(m.filter(x=>x.id!=='post-photo'))[0].eligible).toBe(false);
    expect(candidates([...m,message('no',650,'No')])[0].eligible).toBe(false);
    expect(candidates(m.filter(x=>x.id!=='yes'))[0].eligible).toBe(false);
  });
  it('deduplicates equivalent media and treats later correction photos as the same session revision',()=>{
    const m=sample();const first=candidates(m)[0];
    const second=candidates([...m,{...m[5],id:'duplicate-photo',senderParticipant:cleaner},img('corrected-photo',700)])[0];
    expect(second.sessionId).toBe(first.sessionId);expect(second.revision).not.toBe(first.revision);
    expect(second.photos).toHaveLength(3);
  });
  it('keeps new cleaning evidence independent of earlier sessions',()=>{
    const m=sample();const result=candidates([...m,message('next-pre',800,'Pre cleaning'),img('next-before',810)],start+1000_000);
    expect(result).toHaveLength(2);expect(result[1].sessionId).not.toBe(result[0].sessionId);
    expect(result[1].eligible).toBe(false);expect(result[1].photos.map(p=>p.messageId)).toEqual(['next-before']);
  });
  it('persists one event per session, suppresses replays and revises instead of appending',async()=>{
    const db=new Database(':memory:');
    try{
      const events=new CleaningReportEvents(db,senders,SOP_CONFIRMATION_QUESTION,sopAnswer);
      const m=sample(), load=async()=>m;
      await events.observe(m,load,start+650_000);expect(events.status().pending).toBe(0);
      await events.observe(m,load,start+900_000);expect(events.status().pending).toBe(1);
      const first=db.prepare('SELECT * FROM n1106_report_events').get() as {revision:string;updated_at:number};
      await events.observe(m,load,start+1000_000);
      expect(db.prepare('SELECT * FROM n1106_report_events').get()).toEqual(first);
      const corrected=[...m,img('correction-photo',1100)];
      await events.observe(corrected,async()=>corrected,start+1200_000);
      expect(events.status().pending).toBe(1);
      const second=db.prepare('SELECT * FROM n1106_report_events').get() as {revision:string;evidence_json:string};
      expect(second.revision).not.toBe(first.revision);
      expect(second.evidence_json).not.toContain('PIN');
      expect(second.evidence_json).not.toContain('exhaust fan');
    }finally{db.close();}
  });
});
