// The welcome a first sign-in gives (components/Welcome.tsx), against a fake server and
// a stand-in for the browser's push API, like alerts.cjs:
// - A person the server has not welcomed gets it on the first page they open: the
//   language first, each named in itself, and everything after it in that language.
//   The app behind is dimmed and can't be tapped or tabbed into.
// - How to install: an iPhone gets Safari's steps and is told alerts need the installed
//   app; Android gets Chrome's, and a one-tap Install when the browser offers it; opened
//   from the home screen already, the step is left out.
// - Alerts, yes or not now. Yes asks the phone's permission before anything is saved,
//   turns alerts on for the person and subscribes this phone; "Not now" saves nothing; a
//   phone that says no leaves alerts off and says why.
// - The look round opens Tonight, Photos and Settings behind the card, the app's own bar
//   lit at each; at the end the person is back on the page they were going to, the
//   server is told (PATCH /api/auth/me {welcomed:true}) and it never comes again.
// - A new person answers the three questions before anything can be skipped; Skip, on
//   the look round, ends it for good as well.
// - Someone already welcomed, or a server from before the welcome, is given none.
// - Finished with no signal: the phone remembers, shows it no more, and tells the server
//   when it answers again.
// - Settings > "Show the introduction again" opens it for anyone, closable at any step,
//   and tells the server nothing.
// - In each language at 320 px no step spills sideways or out of its buttons.
// Run like alerts.cjs (BASE_URL, PW_CHANNEL, PLAYWRIGHT_MODULE).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const channel=process.env.PW_CHANNEL??'msedge',base=process.env.BASE_URL||'http://127.0.0.1:5173';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader']});
 const errors=[];
 try {
 const tile=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
 const keyBytes=Array.from({length:65},(_,i)=>i===0?4:i);
 const publicKey=Buffer.from(keyBytes).toString('base64url');
 const IPHONE='Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
 const ANDROID='Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

 // A stand-in for the browser's push API (alerts.cjs has the same): `fake_perm` is what
 // the phone answers when asked ('granted' unless `fake_answer` says otherwise).
 const fakePush=()=>{
  const get=k=>JSON.parse(localStorage.getItem(k)||'null'),put=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
  window.__push=[];
  Object.defineProperty(Notification,'permission',{configurable:true,get:()=>get('fake_perm')||'default'});
  Notification.requestPermission=async()=>{window.__push.push(['permission',Date.now()]);const a=get('fake_answer')||'granted';put('fake_perm',a);return a};
  const sub=d=>({endpoint:d.endpoint,options:{applicationServerKey:new Uint8Array(d.key).buffer},
   toJSON:()=>({endpoint:d.endpoint,keys:{p256dh:'BPk',auth:'au'}}),
   unsubscribe:async()=>{localStorage.removeItem('fake_sub');return true}});
  const pushManager={getSubscription:async()=>{const d=get('fake_sub');return d?sub(d):null},
   subscribe:async o=>{window.__push.push(['subscribe',Date.now()]);const d={endpoint:'https://push.example/new',key:Array.from(new Uint8Array(o.applicationServerKey))};put('fake_sub',d);return sub(d)}};
  const reg={pushManager,update:async()=>{}};
  const sw=navigator.serviceWorker;
  Object.defineProperty(sw,'getRegistration',{value:async()=>reg});
  Object.defineProperty(sw,'register',{value:async()=>reg});
  Object.defineProperty(sw,'ready',{get:()=>Promise.resolve(reg)});
 };
 // Opened from the home screen, as an installed app is.
 const asInstalled=()=>{const real=window.matchMedia.bind(window);window.matchMedia=q=>q.includes('display-mode: standalone')?{matches:true,media:q,addEventListener(){},removeEventListener(){},addListener(){},removeListener(){}}:real(q)};

 const win={start_hour:21,end_hour:0,start:'21:15',end:'00:15'};
 const plan={verdict:'BEST_ODDS',changed:null,wind:{status:'no_wind_data',text:'No wind forecast tonight. Check it yourself.',is_advice:false},calibration:{available:false,n_evaluated:0},
  recommended:{camera:'Charca',camera_id:'c1',species:'Wild boar',runner_up:null,probability:0.7,best_window:win,expect:'Wild boar',classes:[],nights_present:21,active_nights:30,visits:13,photos:40,
   reason:'Wild boar seen 21 of 30 nights at this camera.',caveat:'The camera watches all night.'},
  conditions:{moon_phase:'New Moon',moon_illum:4,darkness_minutes:720,sunset_local:'19:54'},factors:[],where:[],alternates:[],alerts:[],nights_of_data:30,freshness:null};

 // A phone, and the server it talks to. `me`: what the server says about the person
 // (`welcomed` left out is a server from before the welcome). `patch`: how it takes a
 // PATCH of the person ('ok' or 'offline').
 const phone=async({me={welcomed:false},patch='ok',enabled=false,perm=null,answer=null,sub=null,installed=false,userAgent,width=390,height=844,lang=null}={})=>{
  const server={me:{id:'me',email:'ana@estate.local',role:'member',language:lang||'en',...me},patch,enabled,subs:[],log:[]};
  const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:true,isMobile:true,timezoneId:'Europe/Madrid',locale:'en-GB',...(userAgent?{userAgent}:{})});
  await page.addInitScript(([perm,answer,sub,lang])=>{
   if(sessionStorage.getItem('seeded'))return;
   sessionStorage.setItem('seeded','1');localStorage.setItem('gs_token','welcome-fixture');
   if(perm)localStorage.setItem('fake_perm',JSON.stringify(perm));
   if(answer)localStorage.setItem('fake_answer',JSON.stringify(answer));
   if(sub)localStorage.setItem('fake_sub',JSON.stringify(sub));
   if(lang)localStorage.setItem('gs_lang',lang);
  },[perm,answer,sub,lang]);
  await page.addInitScript(fakePush);
  if(installed)await page.addInitScript(asInstalled);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,m=req.method(),json=(b,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(b)});
   if(/\/thumb$|\/file$/.test(p))return route.fulfill({contentType:'image/png',body:tile});
   if(p==='/api/auth/me'&&m==='PATCH'){
    const b=req.postDataJSON();server.log.push(['patch',b,Date.now()]);
    if(server.patch==='offline')return route.abort('internetdisconnected');
    if('language' in b)server.me.language=b.language;
    if('welcomed' in b)server.me.welcomed=b.welcomed;
    return json(server.me);
   }
   if(p==='/api/auth/me')return json(server.me);
   if(p==='/api/notifications/subscriptions'&&m==='POST'){
    const b=req.postDataJSON();server.log.push(['subscribe',b.endpoint,Date.now()]);
    if(!server.subs.includes(b.endpoint))server.subs.push(b.endpoint);
    return json({status:'subscribed',subscriptions:server.subs.length,public_key:publicKey,enabled:server.enabled});
   }
   if(p==='/api/notifications/settings'&&m==='PUT'){
    const b=req.postDataJSON();server.log.push(['put',b,Date.now()]);
    if('enabled' in b)server.enabled=b.enabled;
    return json({enabled:server.enabled,species_ids:['wild_boar'],muted_camera_ids:[],quiet_start:null,quiet_end:null,plan_push:false});
   }
   if(p==='/api/notifications/settings')return json({enabled:server.enabled,configured:true,
    species:[{id:'wild_boar',common_name:'Wild boar',detections:120,selected:true}],cameras:[{id:'c1',name:'Charca',alerts:true}],
    quiet_start:null,quiet_end:null,plan_push:false,public_key:publicKey,subscriptions:server.subs.length});
   if(p==='/api/notifications')return json({unread:0,items:[]});
   if(p==='/api/notifications/read')return json({marked:0});
   if(p==='/api/photos/filters')return json({species:[{id:'wild_boar',common_name:'Wild boar',count:70},{id:'red_deer',common_name:'Red deer',count:12}],cameras:[{id:'c1',name:'Charca',count:60},{id:'c2',name:'Pinar Alto',count:22}]});
   if(p==='/api/photos/highlights')return json({items:[]});
   if(p==='/api/photos')return json({items:[],next_before:null,next_before_id:null});
   if(p==='/api/sits/mine')return json({live:[],to_report:[]});
   if(p==='/api/forecast/tonight')return json({...plan,generated_at:new Date().toISOString()});
   if(p==='/api/alerts'||p==='/api/sits'||p==='/api/stands'||p==='/api/users'||p==='/api/species'||p==='/api/camera-accounts'||p==='/api/cameras')return json([]);
   return json({detail:'Not Found'},404);
  });
  return {page,server};
 };
 const card=page=>page.locator('.welcome-card');
 const step=page=>page.locator('.welcome').getAttribute('data-step');
 const heading=page=>page.locator('.welcome-title').innerText();
 const main=page=>page.locator('.welcome-actions .btn').last();
 const on=async(page,name)=>{await page.waitForFunction(n=>document.querySelector('.welcome')?.getAttribute('data-step')===n,name);await page.waitForTimeout(250)};
 const gone=page=>page.waitForFunction(()=>!document.querySelector('.welcome'));
 const where=page=>page.evaluate(()=>location.pathname+location.hash);
 const patches=(server,key)=>server.log.filter(x=>x[0]==='patch'&&key in x[1]).map(x=>x[1][key]);
 const tab=page=>page.locator('.tabbar .active .tab-label').innerText();
 const inert=page=>page.evaluate(()=>document.querySelector('.layout').inert);
 const fits=async(page,what)=>{
  const bad=await page.evaluate(()=>{
   const out=[];if(document.documentElement.scrollWidth>innerWidth)out.push('the page scrolls sideways');
   const c=document.querySelector('.welcome-card').getBoundingClientRect();
   if(c.left<0||c.right>innerWidth+0.5||c.top<0||c.bottom>innerHeight+0.5)out.push('the card is off the screen');
   for(const el of document.querySelectorAll('.welcome-card .btn, .welcome-title, .welcome-steps li, .lang-row, .welcome-list li'))
    if(el.scrollWidth>el.clientWidth+1)out.push('spills: '+el.textContent.trim().slice(0,40));
   return out});
  assert.deepEqual(bad,[],what);
 };

 // ── A new person on an Android phone: every step, in Finnish, alerts on ──
 {
  const {page,server}=await phone({userAgent:ANDROID});
  await page.goto(base+'/photos?species=wild_boar');
  await card(page).waitFor();
  assert.equal(await step(page),'language');
  assert.equal(await heading(page),'Choose your language');
  assert.equal(await inert(page),true,'the app behind takes no tap and no Tab');
  assert.equal(await page.locator('.welcome-skip').count(),0,'the questions come before anything can be skipped');
  assert.equal(await page.locator('.welcome .icon-btn').count(),0,'no Back on the first step, no Close for a new person');
  assert.equal(await page.locator('.welcome-dots i').count(),7,'seven steps');
  assert.deepEqual(await page.locator('.welcome .lang-row').allInnerTexts(),['English','Suomi','Svenska','Norsk (bokmål)','Español']);
  assert.equal(await page.evaluate(()=>document.querySelector('.welcome').contains(document.activeElement)),true,'focus is in the welcome');
  await page.getByRole('radio',{name:'Suomi'}).click();
  await page.locator('.welcome-title',{hasText:'Valitse kieli'}).waitFor();
  await page.getByText('Tallennettu. Kaikki puhelimesi käyttävät tätä kieltä.').waitFor();
  assert.deepEqual(patches(server,'language'),['fi'],'the language is saved to the person at once');
  assert.equal(await main(page).innerText(),'Jatka');
  await main(page).click();

  // Installing, on Android: Chrome's steps, and a one-tap Install once the browser offers it.
  await on(page,'install');
  assert.equal(await heading(page),'Lisää GameSense aloitusnäytölle');
  assert.equal(await page.locator('.welcome-steps[data-for=android] li').count(),3);
  assert.equal(await page.locator('.welcome-steps[data-for=ios]').count(),0,'only this phone’s steps');
  assert.match(await page.locator('.welcome-steps li').nth(1).innerText(),/”Lisää aloitusnäytölle” tai ”Asenna sovellus”/);
  assert.equal(await page.locator('.welcome-install').count(),0,'no Install button until the browser offers one');
  await page.evaluate(()=>{const e=new Event('beforeinstallprompt');e.prompt=async()=>{window.__asked=(window.__asked||0)+1};e.userChoice=Promise.resolve({outcome:'accepted'});window.dispatchEvent(e)});
  await page.locator('.welcome-install',{hasText:'Asenna GameSense'}).click();
  await page.getByText('Asennettu. Avaa GameSense jatkossa aloitusnäytöltä.').waitFor();
  assert.equal(await page.evaluate(()=>window.__asked),1,'the browser was asked once');
  await page.getByRole('button',{name:'Takaisin'}).click();
  await on(page,'language');
  assert.equal(await page.getByRole('radio',{name:'Suomi'}).getAttribute('aria-checked'),'true');
  await main(page).click();await on(page,'install');
  await main(page).click();

  // Alerts: yes. The phone is asked before anything is saved.
  await on(page,'alerts');
  assert.equal(await heading(page),'Haluatko ilmoitukset tähän puhelimeen?');
  assert.deepEqual(await page.locator('.welcome-actions .btn').allInnerTexts(),['Ei nyt','Kyllä, laita päälle']);
  await page.getByRole('button',{name:'Kyllä, laita päälle'}).click();
  await page.getByText('Päällä. Tämä puhelin saa ilmoitukset.').waitFor();
  const asked=(await page.evaluate(()=>window.__push)).find(x=>x[0]==='permission');
  const put=server.log.find(x=>x[0]==='put'),subscribed=server.log.find(x=>x[0]==='subscribe');
  assert.ok(asked&&put&&subscribed,'asked, saved and subscribed: '+JSON.stringify(server.log));
  assert.deepEqual(put[1],{enabled:true});
  assert.ok(asked[1]<=put[2]&&put[2]<=subscribed[2],'the permission prompt comes first, then the save, then this phone');
  assert.equal(server.enabled,true);assert.deepEqual(server.subs,['https://push.example/new']);
  assert.deepEqual(await page.locator('.welcome-actions .btn').allInnerTexts(),['Jatka'],'answered: only the way on');
  await main(page).click();

  // The look round: each page behind the card, the bar lit at it.
  await on(page,'tonight');
  assert.equal(await where(page),'/');assert.equal(await heading(page),'Tänä yönä');assert.equal(await tab(page),'Tänä yönä');
  assert.equal(await page.locator('.welcome-skip').innerText(),'Ohita');
  const bar=await page.locator('.tabbar').boundingBox(),box=await card(page).boundingBox();
  assert.ok(Math.abs(box.y+box.height-bar.y)<=1,'the card sits on the tab bar, not over it');
  const dim=await page.locator('.welcome-scrim').boundingBox();
  assert.ok(Math.abs(dim.y+dim.height-bar.y)<=1,'and the dim stops at the bar, which shows as it is');
  await page.locator('.tabbar a').nth(1).click({force:true,timeout:2000}).catch(()=>{});
  assert.equal(await where(page),'/','and can’t be tapped');
  await page.locator('h1',{hasText:'Tänä yönä'}).waitFor();
  await main(page).click();
  await on(page,'photos');
  assert.equal(await where(page),'/photos');assert.equal(await tab(page),'Kuvat');
  assert.match(await card(page).innerText(),/valitset eläimet ja kamerat/);
  await page.locator('.photos-filters').getByText('Charca').waitFor();
  await main(page).click();
  await on(page,'settings');
  assert.equal(await where(page),'/settings#notifications');assert.equal(await tab(page),'Lisää');
  await page.getByRole('switch',{name:/^Ilmoitukset/}).waitFor();
  assert.equal(await page.getByRole('switch',{name:/^Ilmoitukset/}).getAttribute('aria-checked'),'true','Settings shows the alerts the welcome turned on');
  await main(page).click();
  await on(page,'more');
  assert.deepEqual(await page.locator('.welcome-list .row-label').allInnerTexts(),['Kartta','Kamerat','Eläimet','Havainnot']);
  assert.equal(await page.locator('.welcome-skip').count(),0);
  assert.deepEqual(patches(server,'welcomed'),[],'nothing is said to the server until it is over');
  assert.equal(await main(page).innerText(),'Aloita GameSensen käyttö');
  await main(page).click();
  await gone(page);
  assert.equal(await where(page),'/photos','back on the page they were going to');
  assert.equal(new URL(page.url()).search,'?species=wild_boar','with what it was asked for');
  assert.equal(await inert(page),false,'and the app is theirs');
  await page.waitForFunction(()=>true);await page.waitForTimeout(400);
  assert.deepEqual(patches(server,'welcomed'),[true],'the server is told once');
  await page.reload();
  await page.locator('h1',{hasText:'Kuvat'}).waitFor();await page.waitForTimeout(800);
  assert.equal(await card(page).count(),0,'never again');
  await page.close();
 }

 // ── "Not now" saves nothing; Skip on the look round ends it for good ──
 {
  const {page,server}=await phone({userAgent:ANDROID});
  await page.goto(base+'/');
  await card(page).waitFor();
  await main(page).click();await on(page,'install');
  await main(page).click();await on(page,'alerts');
  await page.getByRole('button',{name:'Not now'}).click();
  await on(page,'tonight');
  assert.equal(server.log.filter(x=>x[0]==='put'||x[0]==='subscribe').length,0,'nothing turned on');
  assert.equal((await page.evaluate(()=>window.__push)).length,0,'and the phone was not asked');
  await main(page).click();await on(page,'photos');
  await page.locator('.welcome-skip').click();
  await gone(page);
  assert.equal(await where(page),'/');
  await page.waitForTimeout(400);
  assert.deepEqual(patches(server,'welcomed'),[true]);
  await page.close();
 }

 // ── The phone says no: alerts stay off, and the step says why ──
 {
  const {page,server}=await phone({userAgent:ANDROID,answer:'denied'});
  await page.goto(base+'/');
  await card(page).waitFor();
  await main(page).click();await on(page,'install');
  await main(page).click();await on(page,'alerts');
  await page.getByRole('button',{name:'Yes, turn them on'}).click();
  await page.getByRole('alert').filter({hasText:'Notifications are blocked for GameSense.'}).waitFor();
  assert.match(await page.getByRole('alert').innerText(),/You can turn alerts on later in Settings\./);
  assert.equal(server.log.filter(x=>x[0]==='put').length,0,'nothing was turned on for the person');
  assert.deepEqual(await page.locator('.welcome-actions .btn').allInnerTexts(),['Not now','Try again']);
  await page.getByRole('button',{name:'Not now'}).click();
  await on(page,'tonight');
  await page.close();
 }

 // ── An iPhone in Safari: Safari's steps, and alerts wait for the installed app ──
 {
  const {page,server}=await phone({userAgent:IPHONE});
  await page.goto(base+'/');
  await card(page).waitFor();
  await main(page).click();await on(page,'install');
  assert.equal(await page.locator('.welcome-steps[data-for=ios] li').count(),3);
  assert.equal(await page.locator('.welcome-steps[data-for=android]').count(),0);
  assert.match(await page.locator('.welcome-steps li').nth(1).innerText(),/"Add to Home Screen"/);
  assert.equal(await page.locator('.welcome-steps li').first().locator('svg').count(),1,'the Share button is drawn in its step');
  await page.getByText('On an iPhone, alerts only reach the installed app.').waitFor();
  await main(page).click();await on(page,'alerts');
  await page.getByText('On iPhone, notifications only reach an installed app.',{exact:false}).waitFor();
  assert.deepEqual(await page.locator('.welcome-actions .btn').allInnerTexts(),['Continue'],'nothing to answer in a tab');
  await main(page).click();await on(page,'tonight');
  assert.equal(server.log.filter(x=>x[0]==='put').length,0);
  await page.close();
 }

 // ── Opened from the home screen: no install step, and alerts can be answered ──
 {
  const {page,server}=await phone({userAgent:IPHONE,installed:true});
  await page.goto(base+'/');
  await card(page).waitFor();
  assert.equal(await page.locator('.welcome-dots i').count(),6,'six steps');
  await main(page).click();await on(page,'alerts');
  await page.getByRole('button',{name:'Yes, turn them on'}).click();
  await page.getByText('On. This phone will get alerts.').waitFor();
  assert.equal(server.enabled,true);
  await page.close();
 }

 // ── A laptop is shown both phones' steps ──
 {
  const {page}=await phone({width:1280,height:800});
  await page.goto(base+'/');
  await card(page).waitFor();
  await main(page).click();await on(page,'install');
  await page.getByText('On your phone, open this same address in the browser and sign in. Then:').waitFor();
  assert.deepEqual(await page.locator('.welcome-sub').allInnerTexts(),['iPhone and iPad','Android']);
  assert.equal(await page.locator('.welcome-steps li').count(),6);
  await page.close();
 }

 // ── Already welcomed, or a server from before the welcome: none ──
 for(const me of [{welcomed:true},{}]){
  const {page,server}=await phone({me});
  await page.goto(base+'/');
  await page.locator('h1',{hasText:'Tonight'}).waitFor();await page.waitForTimeout(900);
  assert.equal(await card(page).count(),0,'no welcome for '+JSON.stringify(me));
  assert.equal(await inert(page),false);
  assert.deepEqual(patches(server,'welcomed'),[]);
  await page.close();
 }

 // ── Finished with no signal: not shown again, and sent when the server answers ──
 {
  const {page,server}=await phone({userAgent:ANDROID,patch:'offline'});
  await page.goto(base+'/');
  await card(page).waitFor();
  await main(page).click();await on(page,'install');
  await main(page).click();await on(page,'alerts');
  await page.getByRole('button',{name:'Not now'}).click();await on(page,'tonight');
  await page.locator('.welcome-skip').click();
  await gone(page);await page.waitForTimeout(500);
  assert.deepEqual(patches(server,'welcomed'),[true],'tried');
  assert.equal(server.me.welcomed,false,'and lost');
  await page.reload();
  await page.locator('h1',{hasText:'Tonight'}).waitFor();await page.waitForTimeout(900);
  assert.equal(await card(page).count(),0,'the phone remembers');
  assert.deepEqual(patches(server,'welcomed'),[true,true],'and tries again as the app opens');
  server.patch='ok';
  await page.reload();
  await page.locator('h1',{hasText:'Tonight'}).waitFor();
  await page.waitForFunction(()=>!localStorage.getItem('gs_welcomed'));
  assert.equal(server.me.welcomed,true,'the server has it now');
  await page.reload();
  await page.locator('h1',{hasText:'Tonight'}).waitFor();await page.waitForTimeout(700);
  assert.equal(patches(server,'welcomed').length,3,'and is not told again');
  assert.equal(await card(page).count(),0);
  await page.close();
 }

 // ── Settings > Show the introduction again ──
 {
  const {page,server}=await phone({me:{welcomed:true},userAgent:ANDROID,enabled:true,perm:'granted',sub:{endpoint:'https://push.example/phone',key:keyBytes}});
  await page.goto(base+'/settings');
  await page.getByRole('button',{name:'Show the introduction again'}).click();
  await card(page).waitFor();
  assert.equal(await step(page),'language');
  assert.equal(await page.getByRole('button',{name:'Close'}).count(),1,'closable at the first step');
  await main(page).click();await on(page,'install');
  await main(page).click();await on(page,'alerts');
  await page.getByText('On. This phone will get alerts.').waitFor();
  assert.deepEqual(await page.locator('.welcome-actions .btn').allInnerTexts(),['Continue'],'already on: nothing to ask');
  await main(page).click();await on(page,'tonight');
  assert.equal(await where(page),'/');
  await page.getByRole('button',{name:'Close'}).click();
  await gone(page);
  assert.equal(await where(page),'/settings','back in Settings');
  await page.getByRole('button',{name:'Show the introduction again'}).waitFor();
  await page.waitForTimeout(400);
  assert.deepEqual(patches(server,'welcomed'),[],'the server is told nothing');
  assert.equal(server.log.filter(x=>x[0]==='put').length,0);
  await page.close();
 }

 // ── Every step in every language on the narrowest phone ──
 for(const lang of ['en','fi','sv','nb','es']){
  for(const userAgent of [IPHONE,ANDROID]){
   const {page}=await phone({userAgent,width:320,height:568,lang});
   await page.goto(base+'/');
   await card(page).waitFor();
   if(userAgent===ANDROID)await page.evaluate(()=>{const e=new Event('beforeinstallprompt');e.prompt=async()=>{};e.userChoice=new Promise(()=>{});window.dispatchEvent(e)});
   for(const name of ['language','install','alerts','tonight','photos','settings','more']){
    await on(page,name);
    assert.equal(await page.evaluate(()=>document.documentElement.lang),lang);
    await fits(page,`${lang}, ${userAgent===IPHONE?'iPhone':'Android'}, ${name}`);
    if(name==='alerts'&&userAgent===ANDROID)await page.locator('.welcome-actions .btn').first().click();
    else if(name!=='more')await main(page).click();
   }
   await page.close();
  }
 }

 assert.deepEqual(errors,[],'no page errors');
 console.log('PASS: a new person is asked their language, shown how to install on their own phone, asked about alerts (permission first, then saved and subscribed), walked through Tonight, Photos and Settings with the app behind untappable, returned to their page and never welcomed again; skipped, refused, offline, iPhone, installed, laptop, older server and the replay from Settings; every step fits at 320 px in five languages.');
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exit(1)});
