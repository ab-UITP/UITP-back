import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import pg from '../server/node_modules/pg/lib/index.js'
import { hashPassword } from '../server/src/passwords.js'
const API='http://127.0.0.1:3189/api/v1',timings=[],errors=[],prefix=`load_${Date.now().toString(36)}`
const db=new pg.Client({host:'127.0.0.1',port:55439,user:'cardgame',password:'cardgame',database:'cardgame'})
let diagnosticTimer
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;')
process.on('uncaughtException',async error=>{
  clearTimeout(diagnosticTimer)
  const report={passed:false,matchesRequested:20,players:40,error:String(error),stack:error.stack,timings,errors,scope:'Concurrent match creation failed; later gameplay stages were blocked.'}
  writeFileSync('qa/artifacts/load.json',JSON.stringify(report,null,2))
  writeFileSync('qa/artifacts/load.xml',`<?xml version="1.0"?><testsuites><testsuite name="Concurrent load" tests="1" failures="1"><testcase name="20 simultaneous matches / 40 players" classname="Load"><failure message="${escape(error)}">${escape(error.stack)}</failure></testcase></testsuite></testsuites>`)
  console.error(error);await db.end().catch(()=>{});process.exit(1)
})
async function call(cookie,method,path,body,stage){
  const start=performance.now()
  const res=await fetch(`${API}${path}`,{method,headers:{'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)})
  const json=await res.json();if(stage)timings.push({stage,ms:performance.now()-start,status:res.status})
  if(res.status>=400){errors.push({path,status:res.status,json});throw new Error(`${path}: ${res.status}`)}
  return {json,cookie:res.headers.getSetCookie()[0]?.split(';')[0]}
}
const start=Date.now(),users=[]
// Account fixtures excluded from game latency; authentication has separate real API tests.
await db.connect();const passwordHash=hashPassword('Qa_password_123')
for(let i=0;i<40;i++){
  const r=await db.query('INSERT INTO users(login,nickname,password_hash) VALUES($1::text,$1::text,$2) RETURNING id',[`${prefix}_${i}`,passwordHash]),sid=randomUUID()
  await db.query("INSERT INTO sessions(id,user_id,expires_at) VALUES($1,$2,now()+interval '1 day')",[sid,r.rows[0].id]);users.push(`sid=${sid}`)
}
diagnosticTimer=setTimeout(async()=>{
  const r=await db.query("SELECT pid,state,wait_event_type,wait_event,query FROM pg_stat_activity WHERE datname='cardgame' AND pid<>pg_backend_pid() ORDER BY pid")
  writeFileSync('qa/artifacts/load-during.json',JSON.stringify(r.rows,null,2))
},2000)
const matches=await Promise.all(Array.from({length:20},async(_,i)=>{
  const host=users[i*2],guest=users[i*2+1],m=await call(host,'POST','/matches',{},'create'),id=m.json.matchId,code=new URL(m.json.inviteLink).searchParams.get('code')
  await call(guest,'POST',`/matches/${id}/join`,{code},'join');return {host,guest,id}
}))
await Promise.all(matches.map(async m=>{
  for(const cookie of [m.host,m.guest]){
    const s=(await call(cookie,'GET',`/matches/${m.id}/state`,undefined,'state')).json
    await call(cookie,'POST',`/matches/${m.id}/moves`,{type:'pick_trainer',clientMoveId:randomUUID(),payload:{trainerCardId:s.you.trainers[0].id}},'pick')
  }
}))
// Forty concurrent long-poll readers, woken by twenty independent match updates.
const polls=matches.flatMap(m=>[m.host,m.guest].map(async cookie=>{
  const s=(await call(cookie,'GET',`/matches/${m.id}/state`,undefined,'state')).json
  return call(cookie,'GET',`/matches/${m.id}/state?since=${s.stateVersion}`,undefined,'long-poll')
}))
await new Promise(r=>setTimeout(r,100))
await Promise.all(matches.map(m=>call(m.host,'POST',`/matches/${m.id}/moves`,{type:'play_buffs',clientMoveId:randomUUID(),payload:{effects:[]}},'ready')))
await Promise.all(polls)
await Promise.all(matches.map(m=>call(m.guest,'POST',`/matches/${m.id}/moves`,{type:'play_buffs',clientMoveId:randomUUID(),payload:{effects:[]}},'ready')))
for(const m of matches){
  const a=(await call(m.host,'GET',`/matches/${m.id}/state`,undefined,'state')).json,b=(await call(m.guest,'GET',`/matches/${m.id}/state`,undefined,'state')).json
  assert.deepEqual(a.scores,b.scores);assert.deepEqual(a.lastRound,b.lastRound);assert.equal(a.rounds.length,1)
  await call(m.host,'POST',`/matches/${m.id}/surrender`,{},'cleanup')
}
const stats={}
for(const stage of new Set(timings.map(t=>t.stage))){const ms=timings.filter(t=>t.stage===stage).map(t=>t.ms).sort((a,b)=>a-b);stats[stage]={requests:ms.length,p50:Math.round(ms[Math.floor(ms.length*.5)]),p95:Math.round(ms[Math.min(ms.length-1,Math.floor(ms.length*.95))]),max:Math.round(ms.at(-1))}}
const report={matches:20,players:40,durationSeconds:Math.round((Date.now()-start)/1000),errors,statistics:stats,scope:'One round in 20 simultaneous matches + 40 long-poll readers; account setup excluded from latency. No sustained-soak or capacity claim.'}
clearTimeout(diagnosticTimer);await db.end()
writeFileSync('qa/artifacts/load.json',JSON.stringify({...report,passed:true},null,2))
writeFileSync('qa/artifacts/load.xml','<?xml version="1.0"?><testsuites><testsuite name="Concurrent load" tests="1" failures="0"><testcase name="20 simultaneous matches / 40 players" classname="Load"/></testsuite></testsuites>')
console.log(JSON.stringify(report,null,2))
