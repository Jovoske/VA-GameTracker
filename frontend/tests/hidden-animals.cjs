// Photos the cameras sent that no list shows, said to an admin (never silently missing):
// a camera's card says which hidden animals it holds back and how many photos have no
// file yet, and links to Photos' "Hidden animals", where those photos are; one named
// wrongly is fixed in the viewer and leaves that list. Members see none of it, and an
// old saved choice never asks for them. Against fixtures. Run like map-and-stands.cjs
// (BASE_URL, PW_CHANNEL).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const channel=process.env.PW_CHANNEL??'msedge',base=process.env.BASE_URL||'http://127.0.0.1:5173';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader']});
 const errors=[];
 try {
 const tile=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
 const photo='<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#394b3b"/></svg>';
 const ago=h=>new Date(Date.now()-h*3600e3).toISOString();
 const ok={status:'ok',detail:'Reporting normally',producing:true,credits_left:null,hours_since_report:1};
 const shot=(id,h,label,species_id)=>({image_id:id,file_url:`/api/images/${id}/file`,captured_at:ago(h),camera:'PL18',camera_id:'c1',label,species_id,group_size:1,notes_count:0,fixed_by:null});
 const feed=[shot('a1',8,'Wild boar','wild_boar')];
 let held,role;const feedAsks=[];
 const reset=()=>{held=[shot('m1',2,'Mouflon','mouflon'),shot('m2',3,'Mouflon','mouflon')];role='admin';feedAsks.length=0};
 const choices=[['wild_boar','Wild boar',false],['red_deer','Red deer',false],['mouflon','Mouflon',true]]
  .map(([id,name,hidden])=>({id,name,hidden,likely:true,big_game:true,seen:3}));
 const cameras=()=>[{id:'c1',name:'PL18',provider_name:'PL18',name_is_custom:false,can_rename:true,has_device:true,battery_pct:80,battery_level:null,signal_pct:60,model:'FLEX-M',
  image_count:1,empty_count:0,animal_count:1,unchecked_count:0,last_capture:ago(2),last_report_at:ago(1),photo_count:null,photo_limit:null,plan_name:null,cycle_end:null,
  sd_used_mb:null,sd_total_mb:null,retired_at:null,health:ok,
  not_shown:role==='admin'?{hidden:held.length?[{species_id:'mouflon',name:'Mouflon',count:held.length}]:[],no_file:1}:null}];
 const newPage=async(init)=>{
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block',hasTouch:true,timezoneId:'Europe/Madrid',locale:'en-GB'});
  await page.addInitScript(init??(()=>localStorage.setItem('gs_token','hidden-animals-fixture')));
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,method=req.method();
   if(/\/api\/images\/[^/]+\/thumb$/.test(p))return route.fulfill({contentType:'image/png',body:tile});
   if(/\/api\/images\/[^/]+\/file$/.test(p))return route.fulfill({contentType:'image/svg+xml',body:photo});
   const fix=p.match(/^\/api\/images\/([^/]+)\/species$/);
   if(fix&&method==='POST'){
    // As the server does: named as an animal that shows, the photo is no longer hidden.
    const c=choices.find(x=>x.id===req.postDataJSON().species_id),was=held.find(x=>x.image_id===fix[1]);
    held=held.filter(x=>x!==was);
    return route.fulfill({json:{...was,label:c.name,species_id:c.id,fixed_by:'Me',hidden:c.hidden,empty:false,visit:[]}});
   }
   if(method!=='GET')return route.fulfill({json:{}});
   if(p==='/api/photos'){
    feedAsks.push(u.search);
    const apart=u.searchParams.get('hidden')==='true';
    if(apart&&role!=='admin')return route.fulfill({status:403,json:{detail:'Only an admin sees the photos of hidden animals.'}});
    return route.fulfill({json:{items:apart?held:feed,next_before:null}});
   }
   const result=p==='/api/auth/me'?{id:'me',email:'owner@x.local',role}
    :p==='/api/cameras'?cameras()
    :/^\/api\/cameras\/\w+\/images$/.test(p)?[]
    :p==='/api/species/choices'?choices
    :p==='/api/photos/filters'?{people:role==='admin'?0:null,hidden:role==='admin'?held.length:null,
      species:[{id:'wild_boar',common_name:'Wild boar',count:1}],cameras:[{id:'c1',name:'PL18',count:1},{id:'c2',name:'MP1',count:0}]}
    :p==='/api/photos/highlights'?{items:[]}:{};
   return route.fulfill({json:result});
  });
  return page;
 };
 const card=page=>page.locator('article.cam-card',{has:page.getByRole('heading',{name:'PL18',exact:true})});

 // ── The camera's card says what it holds back, and leads to it ──
 reset();
 let page=await newPage();
 await page.goto(base+'/cameras');
 await card(page).waitFor();
 const lines=card(page).locator('.cam-held');
 await lines.first().waitFor();
 assert.deepEqual(await lines.allInnerTexts(),['Not shown, hidden in Settings: Mouflon (2).','1 photo is not downloaded yet.']);
 await lines.first().getByRole('link').click();
 await page.waitForURL(/\/photos/);
 const chip=page.locator('.photos-chip--hidden');await chip.waitFor();
 assert.equal(await chip.getAttribute('aria-pressed'),'true');
 assert.equal(await chip.innerText(),'Hidden animals');
 await page.locator('.photos-hidden-note').waitFor();
 await page.waitForFunction(()=>document.querySelectorAll('.photos-tile').length===2);
 assert.ok(feedAsks.some(q=>q.includes('hidden=true')&&q.includes('cameras=c1')&&!q.includes('species=')),`asked for that camera's (${feedAsks})`);
 assert.equal(await page.getByRole('button',{name:'PL18',exact:true}).getAttribute('aria-pressed'),'true','the camera is chosen');
 assert.match(await page.locator('.photos-hidden-note').innerText(),/Show again/);
 assert.equal(await page.locator('.photos-hidden-note').getByRole('link',{name:'Settings'}).getAttribute('href'),'/settings');

 // ── One named wrongly: fixed in the viewer, it leaves the hidden ones ──
 await page.locator('.photos-tile').first().click();
 await page.getByRole('button',{name:'Wrong animal? Fix it'}).click();
 const sheet=page.locator('.lb-fix');
 await sheet.locator('[data-species="wild_boar"]').click();
 await page.locator('.lb-fixed-by').waitFor();
 await page.getByRole('button',{name:'Back to photos'}).click();
 await page.waitForFunction(()=>document.querySelectorAll('.photos-tile').length===1);
 // An animal chip is the way out: the feed again, as everybody has it.
 await page.locator('.photos-chip',{hasText:'Wild boar'}).click();
 await page.waitForFunction(()=>document.querySelector('.photos-chip--hidden')?.getAttribute('aria-pressed')==='false');
 assert.ok(feedAsks.at(-1).includes('species=wild_boar')&&!feedAsks.at(-1).includes('hidden='),`back to the feed (${feedAsks.at(-1)})`);
 await page.close();

 // ── Nothing held back: no chip, no line ──
 reset();held=[];
 page=await newPage();
 await page.goto(base+'/photos');
 await page.locator('.photos-tile').first().waitFor();await page.waitForTimeout(300);
 assert.equal(await page.locator('.photos-chip--hidden').count(),0);
 await page.close();

 // ── A member sees none of it, and an old saved choice doesn't ask for them ──
 reset();role='member';
 page=await newPage(()=>{localStorage.setItem('gs_token','hidden-animals-fixture');localStorage.setItem('gs.photos.pick',JSON.stringify({species:[],cameras:[],hidden:true}))});
 await page.goto(base+'/photos');
 await page.locator('.photos-tile').first().waitFor();await page.waitForTimeout(500);
 assert.equal(await page.locator('.photos-chip--hidden').count(),0);
 assert.equal(await page.locator('.photos-tile').count(),1);
 assert.ok(feedAsks.length>0&&feedAsks.every(q=>!q.includes('hidden=true')),`never asked for them (${feedAsks})`);
 await page.goto(base+'/photos?hidden=1&camera=c1');
 await page.locator('.photos-tile').first().waitFor();await page.waitForTimeout(300);
 assert.ok(feedAsks.every(q=>!q.includes('hidden=true')),`nor from a link (${feedAsks})`);
 await page.goto(base+'/cameras');
 await card(page).waitFor();await page.waitForTimeout(300);
 assert.equal(await card(page).locator('.cam-held').count(),0);
 await page.close();

 assert.deepEqual(errors,[]);
 console.log('PASS: a camera\'s card says which hidden animals it holds back and how many photos have no file yet, and leads to Photos\' "Hidden animals"; a photo named wrongly leaves it when fixed; admins only');
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exit(1)});
