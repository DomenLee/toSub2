import assert from 'node:assert/strict';
import { createGptpluschSmsClient } from '../src/gptplusch-sms.mjs';
const ticket='session-fixture-ticket';
const ready={status:'READY',phone:'',code:''};
const waiting={status:'WAITING_SMS',phone:'+60123456789',code:''};
const fresh={...waiting,phone:'+60199999999'};
const used={...waiting,status:'CODE_RECEIVED',code:'012345'};
const canceled={...waiting,status:'CANCELLED'};
const redeem=['redeem',{ticket,business:'OpenAI'}];
const status=s=>['status',s];
const error=['start',{code:'SMS_RESULT_UNKNOWN'},502];
function mock(steps,options={}) {
  const calls=[],waits=[],delays=[];let claimed=0,received=0;
  const client=createGptpluschSmsClient({cdk:'openai-fixture',keepSession:true,
    claim:async()=>{claimed++},onReceived:()=>received++,onRetry:x=>waits.push(x),
    sleep:async ms=>{delays.push(ms);assert.ok(delays.length<12,'unexpected retry loop');},...options,
    fetchImpl:async(url,init)=>{
      const action=url.pathname.split('/').at(-1);const body=JSON.parse(init.body);calls.push({action,body});
      const step=steps.shift();assert.ok(step,`unexpected ${action}`);assert.equal(action,step[0]);
      if(action!=='redeem')assert.equal(body.ticket,ticket);
      if(step[1] instanceof Error)throw step[1];
      return new Response(JSON.stringify(step[1]),{status:step[2]||200,headers:step[3]||{}});
    }});
  return {client,calls,waits,delays,claimed:()=>claimed,received:()=>received,done(){assert.equal(steps.length,0);assert.ok(!JSON.stringify(waits).includes(ticket))}};
}
for(const failure of [{code:'SMS_RESULT_UNKNOWN'},new Error('timeout'),{code:'SMS_NO_AVAILABLE_NUMBERS'}]){
 const f=mock([['redeem',failure,502],redeem,status(ready),['start',waiting]]);
 assert.equal((await f.client.getNumber()).number,waiting.phone);assert.equal(f.claimed(),1);assert.deepEqual(f.delays,[30000]);f.done();
}
const f=mock([redeem,status(ready),error,status(ready),['start',{code:'SMS_NO_AVAILABLE_NUMBERS'},400],status(ready),['start',waiting],['status',{},502],['status',new Error('timeout')],status(used)]);
const order=await f.client.getNumber();assert.equal((await f.client.getSms(order.requestId)).code,'012345');
assert.deepEqual(f.delays,[30000,30000,30000,30000]);assert.equal(f.calls.filter(c=>c.action==='redeem').length,1);assert.equal(f.received(),1);f.done();
const changed=mock([redeem,status(ready),['start',waiting],status(waiting),['cancel',{},502],status(canceled),status(canceled),['start',{code:'SMS_NO_AVAILABLE_NUMBERS'},400],status(canceled),['start',fresh],status({...fresh,status:'CODE_RECEIVED',code:'654321'})]);
const first=await changed.client.getNumber();assert.equal((await changed.client.switchNumber(first.requestId)).number,fresh.phone);await changed.client.getSms(first.requestId);
assert.equal(changed.calls.filter(c=>c.action==='redeem').length,1);assert.equal(changed.calls.filter(c=>c.action==='cancel').length,1);assert.equal(changed.received(),1);changed.done();
const pending=mock([redeem,status(waiting),status(waiting),['cancel',{...waiting,status:'CANCEL_PENDING'}],status({...waiting,status:'CANCEL_PENDING'}),status(canceled),status(canceled),['start',fresh]]);
await pending.client.switchNumber((await pending.client.getNumber()).requestId);assert.deepEqual(pending.delays,[30000]);pending.done();
const late=mock([redeem,status(waiting),status(used)]);assert.equal((await late.client.switchNumber((await late.client.getNumber()).requestId)).code,'012345');assert.equal(late.received(),1);late.done();
const interrupted=mock([redeem,status(ready),error],{sleep:async()=>interrupted.client.cancel()});await assert.rejects(()=>interrupted.client.getNumber());assert.ok(!interrupted.calls.some(c=>c.action==='cancel'));interrupted.done();
const bound=mock([redeem,status(waiting),status({...used,phone:fresh.phone})]);const b=await bound.client.getNumber();await assert.rejects(()=>bound.client.getSms(b.requestId));bound.done();
const terminal=mock([redeem,status({status:'EXPIRED',phone:'',code:''})]);await assert.rejects(()=>terminal.client.getNumber());assert.equal(terminal.calls.length,2);terminal.done();
const directState={...waiting,attempt:1,canSwitch:true,remainingSwitches:2};
const direct=mock([['redeem',{ticket,business:'OpenAI',mode:'direct'}],status(directState),status(directState),['switch',{},502],status(directState),status({...directState,phone:fresh.phone,attempt:2})],{cdk:'CS-FIXTURE'});
const d=await direct.client.getNumber();await direct.client.switchNumber(d.requestId);assert.equal(direct.calls.filter(c=>c.action==='switch').length,1);assert.deepEqual(direct.delays,[30000]);direct.done();
const lostStart=mock([redeem,status(ready),error,status(waiting)]);
await lostStart.client.getNumber();assert.equal(lostStart.calls.filter(c=>c.action==='start').length,1);lostStart.done();
const second={...fresh,phone:'+60188888888'};
const repeated=mock([redeem,status(waiting),status(waiting),['cancel',canceled],status(canceled),status(canceled),['start',fresh],status(fresh),['cancel',{...fresh,status:'CANCELLED'}],status({...fresh,status:'CANCELLED'}),status({...fresh,status:'CANCELLED'}),['start',second]]);
const repeatOrder=await repeated.client.getNumber();await repeated.client.switchNumber(repeatOrder.requestId);
assert.equal((await repeated.client.switchNumber(repeatOrder.requestId)).number,second.phone);
assert.equal(repeated.claimed(),1);assert.equal(repeated.calls.filter(c=>c.action==='redeem').length,1);repeated.done();
const cooldown=mock([['redeem',{ticket,business:'OpenAI',mode:'direct'}],status(directState),status({...directState,canSwitch:false}),status(directState),['switch',{}],status({...directState,phone:fresh.phone,attempt:2})],{cdk:'CS-FIXTURE'});
await cooldown.client.switchNumber((await cooldown.client.getNumber()).requestId);assert.deepEqual(cooldown.delays,[30000]);cooldown.done();
console.log('PASS: retained session 30s retry for 502/timeouts/stock, repeated same-ticket ordinary switch, uncertain allocation/cancel reconciliation, late SMS accounting, cancellation and CS cooldown/single mutation');
