import test from "node:test";
import assert from "node:assert/strict";
import { BirthdayCalendar } from "../src/calendar.js";
import { DeliveryMonitor } from "../src/monitor.js";
import { eventsBetween } from "../src/domain.js";
function fixture() {
  const data = new Map(), notifications = [];
  const storage = { async get(k) { return structuredClone(data.get(k)); }, async put(k,v) { data.set(k,structuredClone(v)); }, async list({prefix}) { return new Map([...data].filter(([k]) => k.startsWith(prefix))); } };
  const e = { ctx:{storage}, env:{OWNER_TELEGRAM_ID:"1"}, ops:{ async recipientAllowed(){return true;} }, lifecycle:{ async flush(){notifications.push(true);} } };
  const config = { enabled:true,featuresEnabled:true,members:[{login:"m",displayName:"Маша",birthday:"12-02"}] };
  return {data,e,config,notifications};
}
test("calendar crosses New Year and observes February 29 on February 28 in common years",()=>{
  assert.equal(eventsBetween([{login:"a",displayName:"Аня",birthday:"01-01"}],"2026-12-25","2027-01-04")[0].birthday,"2027-01-01");
  assert.equal(eventsBetween([{login:"a",displayName:"Аня",birthday:"02-29"}],"2027-02-27","2027-03-01")[0].birthday,"2027-02-28");
});
test("an outage covering a whole birthday window is reported once even without an event record",async()=>{
  const f=fixture(), c=new BirthdayCalendar(f.e); f.data.set("calendar-last-date","2026-11-01");
  const plan=await c.plan(f.config,"2026-12-08");
  assert.equal(plan.gap.length,1); assert.equal(plan.work.length,0);
  await c.complete(plan,f.config); await c.complete(plan,f.config);
  assert.equal([...f.data.keys()].filter(k=>k.startsWith("owner-notification:calendar:")).length,1);
});
test("delivery monitoring catches missing messages despite a fresh scheduler heartbeat, with grace and deduplicated alerts",async()=>{
  const f=fixture(), m=new DeliveryMonitor(f.e), now=new Date("2026-11-28T10:00:00Z");
  f.data.set("last-tick",{at:now.toISOString()}); f.data.set("group:m",{botsReady:true}); f.data.set("subscriber:1",{userId:1,active:true});
  assert.equal((await m.check(f.config,now)).problems,0);
  assert.equal((await m.check(f.config,new Date(+now+16*60000))).problems,3);
  await m.check(f.config,new Date(+now+17*60000));
  assert.equal([...f.data.keys()].filter(k=>k.startsWith("owner-notification:monitor:")).length,1);
  f.data.set("delivery:m:2026:1",{status:"sent"});
  for(const part of ["sticker","text"]) f.data.set(`group-reminder:m:2026:10:${part}`,{status:"sent"});
  assert.equal((await m.check(f.config,new Date(+now+18*60000))).problems,0);
});
test("an interrupted sending claim becomes an explicit problem and stopped users are not expected recipients",async()=>{
  const f=fixture(), m=new DeliveryMonitor(f.e), now=new Date("2026-11-28T10:00:00Z");
  f.config.members=[]; f.data.set("subscriber:1",{userId:1,active:false});
  f.data.set("delivery:old",{status:"sending",at:new Date(+now-20*60000).toISOString()});
  await m.check(f.config,now);
  assert.equal((await m.check(f.config,new Date(+now+16*60000))).problems,1);
  f.data.get("delivery:old").reviewed=true;
  assert.equal((await m.check(f.config,new Date(+now+17*60000))).problems,0);
});
