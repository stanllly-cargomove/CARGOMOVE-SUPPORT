// Offline browser coverage: no live Gmail calls or customer data.
import assert from 'node:assert/strict';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const bundle=await build({stdin:{contents:`import React,{useState} from 'react';import{createRoot}from'react-dom/client';import{AutoMail}from'./src/components/admin/AutoMail';import{clearMailSession}from'./src/services/autoMailCache';function App(){const[show,setShow]=useState(true);const[user,setUser]=useState('admin1');return <><div><button onClick={()=>setShow(x=>!x)}>{show?'Other page':'Open Auto Mail'}</button><button onClick={()=>{clearMailSession();setShow(false);}}>Log out</button><button onClick={()=>setUser('admin2')}>Switch user</button></div>{show&&<AutoMail key={user} cacheScope={user}/>}</>}createRoot(document.getElementById('root')).render(<App/>);`,loader:'tsx',resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser',define:{'process.env.NODE_ENV':'"test"'}});
const css=(await Promise.all((await readdir('dist/assets')).filter(file=>file.endsWith('.css')).map(file=>readFile('dist/assets/'+file,'utf8')))).join('\n');
await mkdir('test-results',{recursive:true});
const browser=await chromium.launch({channel:'chrome',headless:true});
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>resolve=done);return {promise,resolve};};
try {
  for(const width of [390,1440]) {
    const page=await browser.newPage({viewport:{width,height:1000}});await page.clock.install();
    const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
    let statusGate=deferred();const inboxGate=deferred(),sentGate=deferred(),scheduleGate=deferred(),contentGate=deferred();
    let version='v1',failScheduled=false,denied=false,connects=0,statuses=0,scheduled=0,contentReads=0;const lists:URL[]=[];
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.pathname==='/styles.css')return route.fulfill({contentType:'text/css',body:css});
      if(url.pathname.startsWith('/assets/'))return route.fulfill({path:'dist'+url.pathname});
      if(url.pathname==='/api/auto-mail/status'){statuses++;await statusGate.promise;return route.fulfill({json:{state:'READY',mailboxConnected:true,oauthReady:true,mailbox:'support@example.com',connectionVersion:version,composeReady:true,richRepliesReady:true,schedulerReady:true,canManageMail:true}});}
      if(url.pathname==='/api/auto-mail/connect') {
        assert.equal(route.request().method(),'POST');
        if (++connects === 1) return route.fulfill({status:503,json:{error:'Cannot start Google authorization.'}});
        return route.fulfill({json:{authorizationUrl:url.origin+'/mock-google'}});
      }
      if(url.pathname==='/mock-google')return route.fulfill({contentType:'text/html',body:'Google consent'});
      if(url.pathname==='/api/auto-mail/threads') {
        if(denied)return route.fulfill({status:409,json:{error:'Gmail access was denied.'}});
        lists.push(url);await (url.searchParams.get('folder')==='sent'?sentGate:inboxGate).promise;
        const more=url.searchParams.has('pageToken');const sent=url.searchParams.get('folder')==='sent';
        return route.fulfill({json:{threads:[{id:`${sent?'sent-':'inbox-'}${more?'second':'first'}`,subject:more?'Older loaded email':sent?'Sent email':version==='v1'?'Cached inbox email':'New mailbox email',from:'Customer <customer@example.com>',to:'customer@example.com',snippet:'Stored mail',unread:false,timestamp:Date.now()}],nextPageToken:more?null:'page2'}});
      }
      if(url.pathname==='/api/auto-mail/outbox'){scheduled++;await scheduleGate.promise;return route.fulfill(failScheduled?{status:503,json:{error:'Scheduled is temporarily unavailable.'}}:{json:{messages:[],nextOffset:null,workerReady:true}});}
      if(url.pathname==='/api/auto-mail/thread'){contentReads++;await contentGate.promise;const id=url.searchParams.get('id')||'';return route.fulfill({json:{id,subject:id.startsWith('sent-')?'Sent email':version==='v1'?'Cached inbox email':'New mailbox email',recipient:'customer@example.com',mailbox:'support@example.com',connectionVersion:version,replyBlocked:'',messages:[{id:`message-${id}`,from:'customer@example.com',to:'support@example.com',date:new Date().toISOString(),body:`Cached content for ${id}`,outbound:false,attachments:false}]}});}
      assert.ok(!url.pathname.startsWith('/api/'),'Unexpected API '+url.pathname);
      return route.fulfill({contentType:'text/html',body:`<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"><div id="root"></div><script>${bundle.outputFiles[0].text}</script>`});
    });
    await page.goto('http://localhost:3000/');
    const loader=page.getByRole('region',{name:'Initializing Auto Mail',exact:true});
    const folders=page.getByRole('navigation',{name:'Mail folders',exact:true});
    const tools=page.getByRole('region',{name:'Mail toolbar',exact:true});
    const progress=page.getByRole('progressbar',{name:'Mailbox initialization progress',exact:true});
    await loader.waitFor();
    await page.getByText('Preparing your mailbox',{exact:true}).waitFor();
    assert.ok(Number(await progress.getAttribute('aria-valuenow'))<25,'Startup begins below the first checkpoint');
    await page.clock.runFor(1000);
    const estimate=Number(await progress.getAttribute('aria-valuenow'));assert.ok(estimate>0&&estimate<25,'Progress advances while the connection is pending');
    assert.equal(await page.getByRole('status',{name:'Loading emails',exact:true}).count(),0,'Startup uses its own screen, never a content skeleton');
    assert.equal(await folders.count(),0,'Mailbox opens after startup has prepared its data');
    await page.screenshot({path:`test-results/auto-mail-startup-${width}.png`,fullPage:true});
    const waitingForInbox=page.waitForRequest(request=>request.url().includes('threads?folder=inbox'));
    statusGate.resolve();await waitingForInbox;
    await page.waitForFunction(()=>document.querySelector('[role=progressbar]')?.getAttribute('aria-valuetext')?.includes('1 of 4'));
    const afterConnection=Number(await progress.getAttribute('aria-valuenow'));assert.ok(afterConnection<25,'A completed step does not jump to its percentage');
    await page.clock.runFor(1000);assert.ok(Number(await progress.getAttribute('aria-valuenow'))>afterConnection);
    inboxGate.resolve();
    await page.waitForFunction(()=>document.querySelector('[role=progressbar]')?.getAttribute('aria-valuetext')?.includes('2 of 4'));
    assert.ok(Number(await progress.getAttribute('aria-valuenow'))<50);
    sentGate.resolve();
    await page.waitForFunction(()=>document.querySelector('[role=progressbar]')?.getAttribute('aria-valuetext')?.includes('3 of 4'));
    await page.clock.runFor(60000);assert.ok(Number(await progress.getAttribute('aria-valuenow'))<=95,'A slow final request never shows completion');
    assert.equal(await loader.isVisible(),true,'Startup waits for Scheduled as well as Inbox and Sent');
    await page.screenshot({path:`test-results/auto-mail-startup-progress-${width}.png`,fullPage:true});
    scheduleGate.resolve();
    await page.getByRole('button',{name:/Cached inbox email/}).waitFor();
    assert.equal(await loader.count(),0);
    await folders.waitFor();
    assert.equal(lists.length,2);assert.equal(scheduled,1);assert.equal(contentReads,2,'Inbox and Sent content begin preloading during initialization');
    contentGate.resolve();const readsBeforeOpen=contentReads;await page.getByRole('button',{name:/Cached inbox email/}).click();await page.getByText('Cached content for inbox-first',{exact:true}).waitFor();assert.equal(contentReads,readsBeforeOpen,'Opening prefetched mail shares its content request instead of fetching again');await page.getByRole('button',{name:'Back to Inbox',exact:true}).click();
    await folders.getByRole('button',{name:'Sent',exact:true}).click();await page.getByRole('button',{name:/Sent email/}).waitFor();
    await folders.getByRole('button',{name:'Scheduled',exact:true}).click();const emptyScheduled=page.getByText('No scheduled messages yet.',{exact:false});await emptyScheduled.waitFor();assert.deepEqual(await emptyScheduled.locator('..').evaluate(element=>{const style=getComputedStyle(element);return [style.display,style.alignItems,style.justifyContent];}),['flex','center','center'],'Empty Scheduled is centered in the card');assert.match(await page.getByRole('searchbox',{name:'Search emails'}).getAttribute('placeholder')||'',/Search Scheduled/);
    assert.equal(lists.length,2);assert.equal(scheduled,1,'Prefetched Scheduled does not load again');
    await folders.getByRole('button',{name:'Inbox',exact:true}).click();await page.getByRole('button',{name:/Cached inbox email/}).waitFor();
    await page.getByRole('button',{name:'Load more',exact:true}).click();await page.getByRole('button',{name:/Older loaded email/}).waitFor();
    await page.getByRole('button',{name:'Other page',exact:true}).click();await page.getByRole('button',{name:'Open Auto Mail',exact:true}).click();
    await page.getByRole('button',{name:/Older loaded email/}).waitFor();assert.equal(await loader.count(),0);
    assert.equal(statuses,1);assert.equal(lists.length,3);
    // Hold background validation on reload: both previously loaded pages must render first.
    statusGate=deferred();await page.reload();
    await page.getByRole('button',{name:/Older loaded email/}).waitFor();assert.equal(await loader.count(),0);
    const refreshed=page.waitForResponse(response=>response.url().includes('/threads?')&&new URL(response.url()).searchParams.has('pageToken'));
    statusGate.resolve();await refreshed;await page.getByRole('button',{name:/Older loaded email/}).waitFor();
    assert.equal(scheduled,1,'Browser reload does not repeat initialization');
    // A fresh administrator never sees another administrator's cached rows.
    statusGate=deferred();await page.getByRole('button',{name:'Switch user',exact:true}).click();await loader.waitFor();
    assert.equal(await page.getByRole('button',{name:/Cached inbox email/}).count(),0);
    statusGate.resolve();await page.getByRole('button',{name:/Cached inbox email/}).waitFor();
    // A changed Gmail connection requires a new initialization, with old mail hidden.
    statusGate=deferred();version='v2';await page.reload();await page.getByRole('button',{name:/Cached inbox email/}).waitFor();
    statusGate.resolve();await page.getByRole('button',{name:/New mailbox email/}).waitFor();assert.equal(await page.getByRole('button',{name:/Cached inbox email/}).count(),0);
    // Clear persisted snapshots and exercise partial failure + retry using the successful folder caches.
    await page.getByRole('button',{name:'Log out',exact:true}).click();
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('cargomove.auto-mail.v1')),null);
    failScheduled=true;await page.getByRole('button',{name:'Open Auto Mail',exact:true}).click();
    await page.getByRole('alert').filter({hasText:'Scheduled is temporarily unavailable.'}).waitFor();
    const reconnect=page.getByRole('button',{name:'Reconnect Gmail',exact:true});
    assert.equal(await reconnect.count(),0);
    assert.equal(await folders.count(),0);
    assert.equal(await loader.count(),1,'Startup stays visible with failed-step status and retry');const beforeRetry=lists.length;
    const paused=await progress.getAttribute('aria-valuenow');await page.clock.runFor(2000);assert.equal(await progress.getAttribute('aria-valuenow'),paused,'Errors pause simulated progress');
    failScheduled=false;await page.getByRole('button',{name:'Retry initialization',exact:true}).click();await page.getByRole('button',{name:/New mailbox email/}).waitFor();
    assert.equal(lists.length,beforeRetry,'Retry reuses successfully loaded folders');
    await page.getByRole('button',{name:'Log out',exact:true}).click();
    denied=true;
    await page.getByRole('button',{name:'Open Auto Mail',exact:true}).click();
    await page.getByRole('alert').filter({hasText:'Gmail access was denied.'}).waitFor();
    assert.equal(connects,0);
    await reconnect.click();
    await page.getByRole('alert').filter({hasText:'Cannot start Google authorization.'}).waitFor();
    await reconnect.click();
    await page.waitForURL('**/mock-google');
    assert.equal(connects,2);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.deepEqual(errors,[]);await page.close();
  }
  console.log('Startup screen with smooth simulated progress, truthful step status, folder prefetch, cached navigation/reload, pagination, isolation, logout and retry passed on mobile/desktop.');
} finally {await browser.close();}
