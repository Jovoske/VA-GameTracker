// "Install GameSense as an app" for somebody already using it in Chrome on Android
// (components/InstallPrompt.tsx), with a fake server and a fake browser offer:
// - The card comes on Tonight once the browser offers to install, over the foot of the
//   page (nothing moves), and the browser's own bar is held back. Install asks the
//   browser; once accepted it says where the app is now.
// - "Not now", or no to the browser's question: gone for a month, and after the third
//   no for good. Settings still has it.
// - Never without an offer, on the other pages, on an iPhone, in the installed app or
//   over the welcome; going on past the welcome's install step counts as "not now".
// - Fits 320 px in all five languages, with 44 px buttons.
// Env: BASE_URL, PLAYWRIGHT_MODULE, PW_CHANNEL.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const base=process.env.BASE_URL||'http://127.0.0.1:5173',channel=process.env.PW_CHANNEL??'msedge';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{})});
 const ANDROID='Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
 const IPHONE='Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
 const errors=[];
 const phone=async({userAgent=ANDROID,width=390,lang='en',later=null,installed=false,welcomed=true}={})=>{
  const ctx=await browser.newContext({viewport:{width,height:800},userAgent,serviceWorkers:'block',hasTouch:true,timezoneId:'Europe/Madrid',locale:'en-GB'});
  const page=await ctx.newPage();page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(([lang,later,installed])=>{
   localStorage.setItem('gs_token','install-fixture');localStorage.setItem('gs_lang',lang);
   if(later&&!localStorage.getItem('gs_install_later'))localStorage.setItem('gs_install_later',JSON.stringify(later));
   if(installed){const real=window.matchMedia.bind(window);window.matchMedia=q=>/standalone/.test(q)?{matches:true,addEventListener(){},removeEventListener(){}}:real(q)}
  },[lang,later,installed]);
  await page.route('**/api/**',route=>{
   const p=new URL(route.request().url()).pathname,json=b=>route.fulfill({contentType:'application/json',body:JSON.stringify(b)});
   if(p==='/api/auth/me')return json({id:'u1',email:'owner@x.local',role:'member',language:lang,welcomed});
   if(p==='/api/forecast/tonight')return json({verdict:'NO_DATA',reason:'No sightings yet.',conditions:{},where:[],factors:[],alternates:[],alerts:[],nights_of_data:0,generated_at:new Date().toISOString()});
   if(p==='/api/notifications/settings')return json({enabled:false,configured:true,species:[{id:'wild_boar',common_name:'Wild boar',detections:120,selected:true}],cameras:[{id:'c1',name:'Charca',alerts:true}],quiet_start:null,quiet_end:null,plan_push:false,public_key:'x',subscriptions:0});
   if(p==='/api/notifications')return json({unread:0,items:[]});
   if(p==='/api/photos/filters')return json({species:[],cameras:[]});
   if(p==='/api/photos/highlights')return json({items:[]});
   if(p==='/api/photos')return json({items:[],next_before:null,next_before_id:null});
   if(p==='/api/analytics/overview')return json({totals:{sightings:0,empty:0,nights:0,cameras:0},by_hour:[],by_camera:[],by_species:[],best_window:null});
   if(p==='/api/sits/mine')return json({live:[],to_report:[]});
   if(['/api/cameras','/api/species','/api/photos/recent','/api/alerts','/api/stands','/api/sits','/api/users','/api/camera-accounts'].includes(p))return json([]);
   return json({});
  });
  return page;
 };
 // The browser's offer; `outcome` is the answer to its question.
 const offer=(page,outcome='accepted')=>page.evaluate(outcome=>{const e=new Event('beforeinstallprompt',{cancelable:true});e.prompt=async()=>{window.__asked=(window.__asked||0)+1};e.userChoice=Promise.resolve({outcome});window.dispatchEvent(e);return e.defaultPrevented},outcome);
 const card=page=>page.locator('.install-ask');
 const tonight=async page=>{await page.goto(base+'/');await page.getByText('No sightings yet.').waitFor()};
 const none=async(page,why)=>{await page.waitForTimeout(250);assert.equal(await card(page).count(),0,why)};
 try{
  // ── asked, and installed ──
  let page=await phone();await tonight(page);
  await none(page,'no offer from the browser, no card');
  const before=(await page.getByText('No sightings yet.').boundingBox()).y;
  assert.equal(await offer(page),true,'the browser’s own bar is held back');
  await card(page).waitFor();
  assert.match(await card(page).innerText(),/^Install GameSense as an app\s*It gets its own icon and opens full screen, like any other app\.\s*Not now\s*Install$/);
  assert.ok(Math.abs((await page.getByText('No sightings yet.').boundingBox()).y-before)<1,'nothing moves when it comes');
  const box=await card(page).boundingBox(),bar=await page.locator('nav.tabbar').boundingBox();
  assert.ok(box.y+box.height<=bar.y,'clear of the tab bar');
  await page.locator('nav.tabbar > a',{hasText:'Photos'}).click();await none(page,'on Tonight only');
  await page.locator('nav.tabbar > a',{hasText:'Tonight'}).click();
  await card(page).getByRole('button',{name:'Install',exact:true}).click();
  await card(page).getByText('Installed. From now on, open GameSense from your home screen.').waitFor();
  assert.equal(await page.evaluate(()=>window.__asked),1);
  await card(page).getByRole('button',{name:'OK'}).click();await none(page,'OK puts it away');
  await page.context().close();

  // ── not now: a month, then again; after the third no, never ──
  page=await phone();await tonight(page);await offer(page);
  await card(page).getByRole('button',{name:'Not now'}).click();await none(page,'Not now puts it away');
  assert.equal(await page.evaluate(()=>window.__asked),undefined,'and the browser asks nothing');
  await page.reload();await page.getByText('No sightings yet.').waitFor();await offer(page);await none(page,'not again the next time');
  await page.context().close();
  const DAY=86400e3,now=Date.now();
  page=await phone({later:{n:1,at:now-31*DAY}});await tonight(page);await offer(page,'dismissed');
  await card(page).getByRole('button',{name:'Install',exact:true}).click();await none(page,'no to the browser is a no');
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gs_install_later')).n),2);
  await page.context().close();
  page=await phone({later:{n:3,at:now-400*DAY}});await tonight(page);await offer(page);await none(page,'three times is enough');
  // Settings has it whatever was said, with the button.
  await page.locator('.tab-more-btn').click();await page.locator('#more-menu a',{hasText:'Settings'}).click();
  await page.getByText('Install GameSense as an app').click();
  await page.locator('.welcome-install').click();await page.getByText('Installed. From now on, open GameSense from your home screen.').waitFor();
  await page.context().close();

  // ── who is not asked ──
  page=await phone({userAgent:IPHONE});await tonight(page);await offer(page);await none(page,'an iPhone has its own way');
  await page.goto(base+'/settings');await page.getByText('Install GameSense as an app').click();await page.getByText('Scroll down and tap "Add to Home Screen".').waitFor();
  await page.context().close();
  page=await phone({installed:true});await tonight(page);await offer(page);await none(page,'the installed app');
  await page.goto(base+'/settings');await page.locator('[data-welcome="again"]').waitFor();
  assert.equal(await page.getByText('Install GameSense as an app').count(),0,'nor its Settings');
  await page.context().close();
  page=await phone({welcomed:false});await page.goto(base+'/');await page.locator('.welcome').waitFor();await offer(page);
  await none(page,'not over the welcome, which has its own button');
  for(const step of ['language','install']){await page.locator(`.welcome[data-step="${step}"]`).waitFor();await page.locator('.welcome-actions .btn').last().click()}
  await page.locator('.welcome[data-step="alerts"]').waitFor();
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gs_install_later')).n),1,'shown how and gone on: not asked again tonight');
  await page.context().close();

  // ── every language on the smallest phone ──
  await Promise.all(['en','fi','sv','nb','es'].map(async lang=>{
   const page=await phone({width:320,lang});await tonight(page);await offer(page);await card(page).waitFor();
   const m=await card(page).evaluate(el=>({spill:[el,...el.querySelectorAll('*')].filter(x=>x.scrollWidth>x.clientWidth+1&&getComputedStyle(x).display!=='inline'&&!x.closest('svg')).map(x=>x.className||x.tagName),tall:[...el.querySelectorAll('button')].map(b=>b.getBoundingClientRect().height),left:el.getBoundingClientRect().left,right:el.getBoundingClientRect().right}));
   assert.deepEqual(m.spill,[],lang+': words fit');assert.ok(m.tall.every(h=>h>=44),lang+': 44 px buttons');assert.ok(m.left>=0&&m.right<=320,lang+': on screen');
   await page.context().close();
  }));
  assert.deepEqual(errors,[]);
  console.log('PASS: Android in the browser is asked to install on Tonight, once a month and three times at most, never over a photo, the map or the welcome, and Settings always has it.');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
