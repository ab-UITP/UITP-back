import {chromium} from '@playwright/test'
import {pathToFileURL} from 'node:url'
import path from 'node:path'
const browser=await chromium.launch({channel:'chrome',headless:true})
try{
  const page=await browser.newPage({viewport:{width:1440,height:1000}})
  for(const [name,file] of [['results','TEST_RESULTS.html'],['frontend','frontend-coverage/index.html'],['backend','backend-coverage/index.html'],['report','REPORT_RU.html']]){
    await page.goto(pathToFileURL(path.resolve('qa/artifacts',file)).href)
    await page.screenshot({path:`qa/artifacts/report-preview-${name}.png`,fullPage:false})
    console.log(`${name}: ${await page.title()} / ${(await page.locator('body').innerText()).slice(0,100)}`)
  }
}finally{await browser.close()}
