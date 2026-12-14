// A camera carried to another spot starts again there (backend app/spots.py): on its
// card an admin says "Moved to a new spot" (a day and a name for the old spot), and a
// camera hung where an earlier one stood "Replaces an earlier camera". Against
// fixtures: what is sent, what the page says and lists after, a refusal in the
// server's words, nothing for a member, and no sideways scroll at 320 px.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const channel=process.env.PW_CHANNEL??'msedge',base=process.env.BASE_URL||'http://127.0.0.1:5173';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader']});
 const errors=[];
 try {
 const ago=h=>new Date(Date.now()-h*3600e3).toISOString();
 const ok={status:'ok',detail:'Reporting normally',producing:true,credits_left:null,hours_since_report:1};
 const cam=(id,name,more={})=>({id,name,provider_name:name,name_is_custom:false,can_rename:true,has_device:true,battery_pct:80,battery_level:null,signal_pct:60,model:'FLEX',
  image_count:10,empty_count:0,last_capture:ago(1),last_report_at:ago(1),photo_count:null,photo_limit:null,plan_name:null,cycle_end:null,sd_used_mb:null,sd_total_mb:null,retired_at:null,health:ok,...more});
 // The waterhole camera, MP14 for a year, that SPYPOINT now calls PL18; and the one hung in its place.
 let cameras,role,posts,beside;
 // `beside`: MP14 hung at the waterhole while the first camera was still there.
 const asks={detail:'MP14 has photos from when MP14-waterhole still had its own camera.',code:'stood_together'};
 const reset=()=>{cameras=[cam('c1','MP14-waterhole',{provider_name:'PL18',name_is_custom:true}),cam('c2','MP14')];role='admin';posts=[];beside=false};
 const newPage=async(width=390)=>{
  const page=await browser.newPage({viewport:{width,height:844},serviceWorkers:'block',hasTouch:true,timezoneId:'Europe/Madrid',locale:'en-GB'});
  await page.addInitScript(()=>localStorage.setItem('gs_token','camera-spots-fixture'));
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',async route=>{
   const req=route.request(),p=new URL(req.url()).pathname,json=(b,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(b)});
   if(p==='/api/auth/me')return json({id:'u1',email:'owner@x.local',role});
   if(p==='/api/cameras')return json(cameras);
   if(/\/api\/cameras\/\w+\/images/.test(p))return json([]);
   if(p==='/api/cameras/c1/moved'){
    const body=JSON.parse(req.postData());posts.push([p,body]);
    if(body.name==='MP14')return json({detail:'Another camera is already called MP14. Pick another name.'},409);
    if(body.replaced_by&&beside&&!body.together)return json(asks,409);
    if(body.replaced_by){cameras=[cam('c1','MP14'),cam('c3','MP14-waterhole',{provider_name:'PL18',name_is_custom:true,image_count:3})];return json({old:{id:'c1',name:'MP14'},camera:{id:'c3',name:'MP14-waterhole'}})}
    cameras=[{...cameras[0],provider_name:body.name,has_device:false,retired_at:new Date().toISOString(),health:{...ok,status:'retired',detail:'Retired',producing:false}},
     cameras[1],cam('c3','PL18',{image_count:3})];
    return json({old:{id:'c1',name:body.name},camera:{id:'c3',name:'PL18'}});
   }
   if(p==='/api/cameras/c2/replaces'){
    const body=JSON.parse(req.postData());posts.push([p,body]);
    if(beside&&!body.together)return json(asks,409);
    cameras=[{...cameras[0],provider_name:'MP14',has_device:true,retired_at:null,health:ok},cameras[2]];
    return json({id:'c1',name:'MP14-waterhole'});
   }
   return json({});
  });
  return page;
 };
 const card=(page,name)=>page.locator('article.cam-card',{has:page.getByRole('heading',{name,exact:true})});
 const menu=async(page,name)=>{await card(page,name).locator('.cam-more').click();return card(page,name).locator('.menu button').allInnerTexts()};
 const today=await (async()=>{const d=new Date(new Date().toLocaleString('en-US',{timeZone:'Europe/Madrid'}));return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`})();

 // ── Moved to a new spot
 reset();
 let page=await newPage();
 await page.goto(base+'/cameras');
 await card(page,'MP14-waterhole').waitFor();
 // No spot stands empty yet, so there is nothing a camera could replace.
 assert.deepEqual(await menu(page,'MP14-waterhole'),['Rename','Moved to a new spot','Retire camera']);
 await card(page,'MP14-waterhole').locator('.menu button',{hasText:'Moved to a new spot'}).click();
 const moved=page.getByRole('form',{name:'MP14-waterhole moved to a new spot'});
 await moved.waitFor();
 const day=moved.getByLabel('First day at the new spot'),old=moved.getByLabel('Name for the old spot');
 assert.equal(await day.inputValue(),today,'today, until somebody says another day');
 assert.equal(await day.getAttribute('max'),today,'never a day to come');
 assert.equal(await old.inputValue(),'','no guess at what the old spot is called');
 assert.equal(await moved.getByRole('button',{name:'Save'}).isDisabled(),true);
 assert.match(await moved.innerText(),/Photos from before that day stay with the old spot\. The camera starts again as MP14-waterhole\./,'the camera keeps the name it has');
 const at=moved.getByLabel('At the old spot now');
 assert.deepEqual(await at.locator('option').allInnerTexts(),['No camera','MP14'],'the other cameras that could hang there');
 // A refusal is said in the server's words, and nothing changes.
 await old.fill('MP14');
 await moved.getByRole('button',{name:'Save'}).click();
 await moved.getByRole('alert').waitFor();
 assert.equal(await moved.getByRole('alert').innerText(),'Could not save that. Another camera is already called MP14. Pick another name.');
 assert.equal(await page.locator('article.cam-card').count(),2);
 await old.fill(' MP14-waterhole ');
 assert.match(await moved.innerText(),/The camera starts again as PL18\./,'the old spot takes that name, so the camera goes by its own');
 await day.fill('2026-12-10');
 await moved.getByRole('button',{name:'Save'}).click();
 await card(page,'PL18').waitFor();
 assert.deepEqual(posts.at(-1),['/api/cameras/c1/moved',{moved_on:'2026-12-10',name:'MP14-waterhole'}]);
 assert.equal(await page.locator('span.sr-only[role=status]').innerText(),'Moved. MP14-waterhole keeps its photos; PL18 starts again.');
 assert.equal(await moved.count(),0,'the form is gone');
 assert.deepEqual(await page.locator('article.cam-card h2').allInnerTexts(),['MP14','PL18']);
 // The old spot is out of the plan, with its photos, under Retired.
 assert.match(await page.locator('.cam-retired').innerText(),/MP14-waterhole/);

 // ── Replaces an earlier camera: now a spot stands empty
 assert.deepEqual(await menu(page,'MP14'),['Rename','Moved to a new spot','Replaces an earlier camera','Retire camera']);
 await card(page,'MP14').locator('.menu button',{hasText:'Replaces an earlier camera'}).click();
 const replaces=page.getByRole('form',{name:'MP14 replaces an earlier camera'});
 await replaces.waitFor();
 const which=replaces.getByLabel('Spot it stands at now');
 assert.deepEqual(await which.locator('option').allInnerTexts(),['MP14-waterhole'],'only a spot with no camera');
 assert.match(await replaces.innerText(),/Its photos join that spot’s, under the spot’s name\./);
 // Both stood at the waterhole for a while: the app asks, it does not refuse.
 beside=true;
 const both2=replaces.getByRole('switch',{name:/Both stood at the same spot then/});
 assert.equal(await both2.count(),0,'not asked until the photos overlap');
 await replaces.getByRole('button',{name:'Save'}).click();
 await both2.waitFor();
 assert.equal(await replaces.getByRole('alert').innerText(),'MP14 has photos from when MP14-waterhole still had its own camera.','the question, not "Could not save that."');
 assert.match(await both2.innerText(),/If not, say first that MP14 moved to a new spot\./);
 assert.equal(await both2.getAttribute('aria-checked'),'false');
 assert.equal(await replaces.getByRole('button',{name:'Save'}).isDisabled(),true,'nothing is joined until it is said');
 assert.deepEqual(posts.at(-1),['/api/cameras/c2/replaces',{spot_id:'c1'}]);
 await both2.click();
 await replaces.getByRole('button',{name:'Save'}).click();
 await card(page,'MP14-waterhole').waitFor();
 assert.deepEqual(posts.at(-1),['/api/cameras/c2/replaces',{spot_id:'c1',together:true}]);
 assert.equal(await page.locator('span.sr-only[role=status]').innerText(),'Done. MP14-waterhole has this camera now.');
 assert.deepEqual(await page.locator('article.cam-card h2').allInnerTexts(),['MP14-waterhole','PL18']);
 assert.equal(await page.locator('.cam-retired').count(),0);
 // Escape closes a form and gives the "…" back.
 await card(page,'PL18').locator('.cam-more').click();
 await card(page,'PL18').locator('.menu button',{hasText:'Moved to a new spot'}).click();
 await page.getByRole('form',{name:'PL18 moved to a new spot'}).waitFor();
 assert.equal(await page.getByLabel('Name for the old spot').inputValue(),'','its own name goes with it: the old spot needs one');
 assert.equal(await page.getByRole('form',{name:'PL18 moved to a new spot'}).getByRole('button',{name:'Save'}).isDisabled(),true);
 await page.keyboard.press('Escape');
 assert.equal(await page.getByRole('form').count(),0);
 await page.close();

 // ── One answer when another camera hangs at the old spot now
 reset();
 page=await newPage();
 await page.goto(base+'/cameras');
 await card(page,'MP14-waterhole').waitFor();
 await menu(page,'MP14-waterhole');
 await card(page,'MP14-waterhole').locator('.menu button',{hasText:'Moved to a new spot'}).click();
 const both=page.getByRole('form',{name:'MP14-waterhole moved to a new spot'});
 await both.getByLabel('At the old spot now').selectOption({label:'MP14'});
 assert.equal(await both.getByLabel('Name for the old spot').count(),0,'the old spot needs no name: it has a camera');
 assert.match(await both.innerText(),/Photos from before that day stay at the old spot, which carries on as MP14\. The camera starts again as MP14-waterhole\./,'both cameras keep their names');
 await both.getByLabel('First day at the new spot').fill('2026-12-10');
 beside=true;
 await both.getByRole('button',{name:'Save'}).click();
 const said=both.getByRole('switch',{name:/Both stood at the same spot then/});
 await said.waitFor();
 assert.equal(await both.getByRole('button',{name:'Save'}).isDisabled(),true);
 await said.click();
 await both.getByRole('button',{name:'Save'}).click();
 await both.waitFor({state:'detached'});
 assert.deepEqual(posts.at(-1),['/api/cameras/c1/moved',{moved_on:'2026-12-10',replaced_by:'c2',together:true}]);
 assert.equal(await page.locator('span.sr-only[role=status]').innerText(),'Moved. MP14 keeps its photos; MP14-waterhole starts again.');
 assert.deepEqual(await page.locator('article.cam-card h2').allInnerTexts(),['MP14','MP14-waterhole']);
 assert.equal(await page.locator('.cam-retired').count(),0,'the old spot has a camera: it stays in the plan');
 await page.close();

 // ── Only an admin moves a camera
 reset();role='member';
 page=await newPage();
 await page.goto(base+'/cameras');
 await card(page,'MP14').waitFor();
 assert.deepEqual(await menu(page,'MP14'),['Rename']);
 await page.close();

 // ── A 320 px phone: the form fits
 reset();
 page=await newPage(320);
 await page.goto(base+'/cameras');
 await card(page,'MP14-waterhole').waitFor();
 await menu(page,'MP14-waterhole');
 await card(page,'MP14-waterhole').locator('.menu button',{hasText:'Moved to a new spot'}).click();
 await page.getByRole('form',{name:'MP14-waterhole moved to a new spot'}).waitFor();
 const over=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
 assert.equal(over,0,`the page is ${over} px too wide with the form open`);
 await page.close();

 assert.deepEqual(errors,[]);
 console.log('PASS: a camera moved to a new spot (a day, a name for the old spot, a refusal in words), one answer when another camera hangs at the old spot, a camera that replaces an earlier one, both asking first when the two stood there together, admins only, and the form fits 320 px');
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exit(1)});
