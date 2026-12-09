import pg from '../server/node_modules/pg/lib/index.js'
import {writeFileSync} from 'node:fs'
const db=new pg.Client({host:'127.0.0.1',port:55439,user:'cardgame',password:'cardgame',database:'cardgame',connectionTimeoutMillis:3000})
await db.connect()
const r=await db.query("SELECT pid,state,wait_event_type,wait_event,query,now()-xact_start AS transaction_age FROM pg_stat_activity WHERE datname='cardgame' AND pid<>pg_backend_pid() ORDER BY pid")
writeFileSync('qa/artifacts/database-diagnostics.json',JSON.stringify(r.rows,null,2));console.log(JSON.stringify(r.rows,null,2));await db.end()
