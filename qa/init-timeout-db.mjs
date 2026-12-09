import pg from '../server/node_modules/pg/lib/index.js'
import { readFile } from 'node:fs/promises'
const client=new pg.Client({host:'127.0.0.1',port:55439,user:'cardgame',password:'cardgame',database:'postgres'})
await client.connect()
if(!(await client.query("SELECT 1 FROM pg_database WHERE datname='cardgame_timeout'")).rowCount){
  await client.query('CREATE DATABASE cardgame_timeout')
  const target=new pg.Client({host:'127.0.0.1',port:55439,user:'cardgame',password:'cardgame',database:'cardgame_timeout'})
  await target.connect()
  for(const name of ['01_extensions.sql','02_schema.sql','03_seed.sql'])await target.query(await readFile(new URL(`../card-game-db/db/init/${name}`,import.meta.url),'utf8'))
  await target.end()
}
await client.end()
