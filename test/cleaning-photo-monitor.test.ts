import { describe, expect, it } from 'vitest';
import type { SimpleMessage } from '../src/services/backend.js';
import { cleaningStage, eligiblePhotoMessage, formatCleaningReply, isFinalMarker, sopAnswer, canReviewCleaning, SOP_CONFIRMATION_QUESTION } from '../src/services/cleaning-photo-monitor.js';

const now=Date.now();
const options={group:'123@g.us',senders:new Set(['456@s.whatsapp.net','789@lid'])};
const photo:SimpleMessage={id:'id',chatId:options.group,body:'',from:'456@s.whatsapp.net',to:options.group,
 timestamp:Math.floor(now/1000),fromMe:false,hasMedia:true,type:'image'};
describe('Cleaning photo review safety',()=>{
 it('asks a single whole-SOP question and requires explicit YES',()=>{
  expect(SOP_CONFIRMATION_QUESTION).toBe('Have you looked at the SOP and have you completed everything in it? Please reply YES or NO.');
  expect(sopAnswer('YES')).toBe('yes');
  expect(sopAnswer('Yes, all done.')).toBe('yes');
  expect(sopAnswer('No, still cleaning')).toBe('no');
  expect(sopAnswer('yes but not finished')).toBeNull();
  expect(sopAnswer('ok')).toBeNull();
  expect(canReviewCleaning('not_asked')).toBe(false);
  expect(canReviewCleaning('awaiting')).toBe(false);
  expect(canReviewCleaning('confirmed')).toBe(true);
 });
 it('recognizes explicit stage and final markers',()=>{
  expect(cleaningStage('BEFORE')).toBe('before');
  expect(cleaningStage('After cleaning: kitchen')).toBe('after');
  expect(cleaningStage('AFTER DONE')).toBe('after');
  expect(isFinalMarker('AFTER DONE')).toBe(true);
  expect(cleaningStage('We can come after 4pm')).toBe('unknown');
 });
 it('only accepts recent authorized group photos and markers',()=>{
  const eligible=(m:SimpleMessage)=>eligiblePhotoMessage(m,options,now-1000,now);
  expect(eligible(photo)).toBe(true);
  expect(eligible({...photo,chatId:'999@g.us'})).toBe(false);
  expect(eligible({...photo,from:'111@s.whatsapp.net'})).toBe(false);
  expect(eligible({...photo,from:'111@s.whatsapp.net',senderAlt:'789@lid'})).toBe(true);
  expect(eligible({...photo,fromMe:true})).toBe(false);
  expect(eligible({...photo,timestamp:photo.timestamp-60})).toBe(false);
  expect(eligible({...photo,type:'chat',body:'AFTER DONE',hasMedia:false})).toBe(true);
  expect(eligible({...photo,type:'chat',body:'hello',hasMedia:false})).toBe(false);
  expect(eligible({...photo,type:'chat',body:'YES',hasMedia:false})).toBe(true);
 });
 it('reports defects and missing evidence without approving departure',()=>{
  const reply=formatCleaningReply('after',{issues:['Clean sink'],missing:['Open fridge'],confirmation:['No musty smell']},true,1);
  expect(reply).toContain('Clean sink');
  expect(reply).toContain('Open fridge');
  expect(reply).toContain('No musty smell');
  expect(reply).toContain('Could not open 1 photo');
  expect(reply).toContain('owner’s final approval');
 });
 it('analyzes unlabelled photos but requests stage confirmation',()=>{
  const reply=formatCleaningReply('unknown',{issues:['Hair on floor'],missing:[],confirmation:[]},false,0);
  expect(reply).toContain('Hair on floor');
  expect(reply).toContain('BEFORE or AFTER');
 });
});
