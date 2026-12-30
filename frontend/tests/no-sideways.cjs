// Nothing to scroll sideways for. Tonight's animals sat on one line that scrolled, five of
// the eight off a phone's screen, and so did those of the Calendar, Patterns, an animal's
// photos and the map's Activity; on a phone on its side the menu hid its last three pages.
// Every page is read at 390 and 320 px and on its side, with seven animals, in English and
// the languages with the longest names: no page is wider than the phone and nothing but a
// strip of photos moves sideways. Then the folded lists: the most seen and
// the picked in view and the rest behind "3 more", never "1 more"; two rows on Tonight,
// with the same room held while they load; no chip moving as others are picked; on the map
// one row where the phone is short, folded again by a choice. And a camera's card leads to
// all its photos without going along its strip.
// Run like map-and-stands.cjs (BASE_URL, PW_CHANNEL).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const channel=process.env.PW_CHANNEL??'msedge',base=process.env.BASE_URL||'http://127.0.0.1:5173';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader']});
 const errors=[];
 try {
 const tile=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
 const ids=['wild_boar','red_deer','fallow_deer','mouflon','roe_deer','ibex','fox'];
 const names={en:['Wild boar','Red deer','Fallow deer','Mouflon','Roe deer','Ibex','Fox'],fi:['Villisika','Saksanhirvi','Kuusipeura','Mufloni','Metsäkauris','Vuorikauris','Kettu'],es:['Jabalí','Ciervo','Gamo','Muflón','Corzo','Cabra montés','Zorro']};
 const now=Date.now(),ago=h=>new Date(now-h*3600e3).toISOString(),day=n=>new Date(now-n*864e5).toISOString().slice(0,10);
 const cams=[['c1','PL19 Charca del Barranco'],['c2','Puesto de la Fuente Vieja norte'],['c3','PL07']];
 const label=(l,i)=>names[l][i%ids.length];
 const photos=l=>Array.from({length:24},(_,i)=>({image_id:`p${i}`,id:`p${i}`,file_url:`/api/images/p${i}/file`,captured_at:ago(i*3+1),camera:cams[i%3][1],camera_id:cams[i%3][0],species_id:ids[i%7],label:label(l,i),count:1,group_size:1,is_empty_frame:false,checked:true,notes_count:0}));
 const seen={visits:12,nights:90,cameras:3,level:1.1,why:null};
 const answer=(path,q,l,few)=>{
  const n=few??ids.length,where=cams.map(([camera_id,camera],i)=>({camera_id,camera,species:label(l,i),verdict:'BEST_ODDS',nights_present:9-i,active_nights:14,best_window:{start_hour:21,end_hour:0,start:'21:15',end:'00:15'},classes:[{label:label(l,i),visits:12}]}));
  if(path==='/api/auth/me')return {id:'me',email:'admin@x.es',role:'admin'};
  if(path==='/api/species')return ids.slice(0,n).map((id,i)=>({id,common_name:names[l][i],huntable:true,hidden:false,is_priority:true,big_game:true,detections:800-i*100}));
  if(path==='/api/forecast/tonight')return {verdict:'BEST_ODDS',generated_at:ago(0),nights_of_data:60,lately_nights:14,wind:null,alternates:where.slice(1),where,overall:where,
   recommended:{camera:cams[0][1],camera_id:'c1',species:label(l,0),probability:.7,best_window:where[0].best_window,nights_present:9,active_nights:14,reason:`${label(l,0)}: 9/14.`,caveat:'',classes:where[0].classes},
   conditions:{moon_phase:'waning',moon_illum:71,darkness_minutes:840,wind_dir_deg:315,wind_speed_kmh:12,sunset_local:'17:51'}};
  if(path==='/api/analytics/overview')return {totals:{sightings:420,empty:90,nights:60,cameras:3},best_window:{start_hour:21,end_hour:0,share_pct:40},by_hour:Array.from({length:24},(_,hour)=>({hour,count:hour%7})),by_camera:cams.map(([id,name],i)=>({id,name,sightings:90-i*20})),by_species:ids.map((species,i)=>({species,label:names[l][i],name:names[l][i],count:80-i*9}))};
  if(path==='/api/calendar')return {today:day(0),nights:365,cameras:3,generated_at:ago(0),species:ids.slice(0,6).map((id,i)=>({id,name:names[l][i],visits:90,periods:[{kind:'rut',from:'11-01',to:'01-15',now:false,days_left:null,starts_in:20,seen}],months:Array.from({length:12},(_,m)=>({month:m+1,visits:8,nights:60,cameras:3,compared:3,level:1,why:null}))}))};
  if(path==='/api/insights')return {outlook:[],unidentified:0,composition:ids.map((id,i)=>({label:names[l][i],species_id:id,count:60-i*5,visits:60-i*5,top_camera:cams[0][1]})),correlations:[{kind:'time',statement:'21-24 h.',strength:.6,sample:80}]};
  if(path==='/api/insights/patterns')return {nights:60,tested:true,shuffles:200,scopes:[{key:'all',label:l==='fi'?'Kaikki eläimet':l==='es'?'Todos los animales':'All animals',drivers:[],total_nights:60,sightings:300},...ids.slice(0,6).map((key,i)=>({key,label:names[l][i],drivers:[],total_nights:60,sightings:50}))]};
  if(path==='/api/species/spotted')return ids.map((id,i)=>({id,name:names[l][i],count:800-i*100,last_seen:ago(5),thumb_image_id:`p${i}`,classes:['Sow + piglets','Sounder','Boar','Young boar'].map((c,k)=>({label:`${c} ${names[l][i]}`,count:90-k,key:c}))}));
  if(/^\/api\/species\/[^/]+\/photos$/.test(path))return {items:photos(l),next_before:null};
  if(path==='/api/photos/filters')return {species:ids.map((id,i)=>({id,common_name:names[l][i],count:90-i})),cameras:cams.map(([id,name])=>({id,name,count:30})),people:0,hidden:0};
  if(path==='/api/photos/highlights')return {items:photos(l).slice(0,4).map(p=>({...p,notes:[{id:`n${p.id}`,kind:'worth',text:'Big one, third night running',author:'Pedro',is_mine:false,created_at:p.captured_at}]}))};
  if(path==='/api/photos'){const c=q.get('cameras');return {items:photos(l).filter(p=>!c||p.camera_id===c),next_before:null}}
  if(path==='/api/cameras'||path==='/api/map/cameras')return cams.map(([id,name],i)=>({id,name,lat:39.09+i*.004,lon:-1.36+i*.004,status:'active',health:{state:'ok'},battery_pct:80,signal_pct:70,photo_count:120,image_count:120,empty_count:9,last_report_at:ago(1),last_image_at:ago(2),latest:null}));
  if(/^\/api\/cameras\/[^/]+\/images$/.test(path))return photos(l).map(p=>({...p,reviewed:false}));
  if(path==='/api/map/activity')return {nights:+q.get('nights'),part:q.get('part'),hours:[18,8],species:q.get('species'),species_label:null,first_night:day(7),last_night:day(1),so_far:false,species_options:ids.map((species_id,i)=>({species_id,label:names[l][i],visits:20-i})),
   cameras:cams.map(([camera_id,name],i)=>({camera_id,name,lat:39.09+i*.004,lon:-1.36+i*.004,visits:6,watched_nights:7,blind_nights:0,checking_nights:0,nights_with:4,per_night:.86,by_species:[],read:'4/7',peak:null}))};
  if(path==='/api/map/tonight')return {conditions:{wind_dir_deg:315,wind_speed_kmh:12},airflow:{source:'synoptic',wind_dir_deg:315,wind_speed_kmh:12},zones:[],stands:[],safe_ground:{status:'ok',cells:[]},routes:[],scent_range_m:320,terrain_loaded:true};
  if(path==='/api/sits/mine')return {live:[],to_report:[]};
  if(['/api/alerts','/api/animals','/api/stands','/api/sits'].includes(path))return [];
  return undefined;
 };
 const open=async(width,height,lang='en')=>{
  const ctx=await browser.newContext({viewport:{width,height},serviceWorkers:'block',hasTouch:true,isMobile:true,timezoneId:'Europe/Madrid',locale:'en-GB'}),page=await ctx.newPage();
  page.now={lang};page.asked=[];
  await page.addInitScript(l=>{localStorage.setItem('gs_token','sideways-fixture');localStorage.gs_lang??=l},lang);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/,r=>r.fulfill({contentType:'image/png',body:tile}));
  await page.route('**/api/**',async r=>{const u=new URL(r.request().url());
   if(/\/images\/[^/]+\/(thumb|file)$/.test(u.pathname))return r.fulfill({contentType:'image/png',body:tile});
   if(u.pathname==='/api/map/activity')page.asked.push(u.searchParams.get('species'));
   if(u.pathname==='/api/species'&&page.now.held)await page.now.held;
   const body=answer(u.pathname,u.searchParams,page.now.lang,page.now.few);
   return body===undefined?r.fulfill({status:404,json:{detail:'Not Found'}}):r.fulfill({json:body})});
  return page;
 };
 // Tonight on a phone that has never shown it, with this many animals and these picked.
 const fresh=async(page,{lang='en',few,pick,held}={})=>{page.now={lang,few,held};
  await page.evaluate(([l,p])=>{for(const k of Object.keys(localStorage))if(k!=='gs_token')localStorage.removeItem(k);localStorage.gs_lang=l;if(p)localStorage.gs_species_filter=JSON.stringify(p)},[lang,pick]);
  await page.goto(base+'/')};
 // Everything is measured once the app's own font is in: the stand-in is wider.
 // What a thumb would have to go looking for: a box that scrolls sideways, but for strips
 // of photos, and anything to tap past the edge of the screen.
 const sideways=page=>page.evaluate(async()=>{await document.fonts.ready;const out=[],wide=document.documentElement.scrollWidth-innerWidth;
  if(wide>0)out.push(`the page is ${wide}px wider than the phone`);
  for(const el of document.querySelectorAll('body *')){
   if(!el.getClientRects().length||el.closest('.wal-row,.cam-strip,.cam-strip-row,.maplibregl-map'))continue;
   const name=`${el.tagName.toLowerCase()}.${String(el.className?.baseVal??el.className).replace(/ /g,'.')}`,more=el.scrollWidth-el.clientWidth;
   if(more>1&&/auto|scroll/.test(getComputedStyle(el).overflowX))out.push(`${name} hides ${more}px to the side`);
   if(el.matches('a,button,input,select')&&el.getBoundingClientRect().right>innerWidth+1)out.push(`${name} "${el.textContent.trim()}" is past the edge`);
  }
  return out});
 const unfold=page=>page.evaluate(()=>document.querySelectorAll('details').forEach(d=>{d.open=true}));
 const pages=[['/','.tn-chip'],['/calendar','.cal-chips .chip'],['/insights','.weather-scopes .chip'],['/animals','.an-species'],['/photos','.photos-tile'],['/cameras','.cam-thumb'],['/map?view=activity','.mode-chips [role=radio]']];
 const everyPage=async lang=>{
  const page=await open(390,844,lang);
  const read=async what=>{for(const [width,height] of [[320,568],[390,844],[667,375]]){await page.setViewportSize({width,height});await page.waitForTimeout(60);assert.deepEqual(await sideways(page),[],`${what} at ${width} px in ${lang}`)}};
  await page.goto(base+'/');
  for(const [path,ready] of pages){
   // From page to page inside the app, as a tap on a tab does it.
   await page.evaluate(to=>{history.pushState({},'',to);dispatchEvent(new PopStateEvent('popstate'))},path);await page.locator(ready).nth(1).waitFor();await unfold(page);await read(path);
   if(path==='/animals'){await page.locator('.an-species').first().tap();await page.locator('.an-sheet .an-tile').first().waitFor();await read('an animal’s photos')}
   const more=page.locator('[aria-expanded=false].chip-quiet');
   if(await more.count()){await more.tap();await read(`${path} with every animal shown`)}
  }
  await page.context().close();
 };

 const folded=async()=>{
 // Tonight: the four seen most and "3 more", which "Edit list" waits behind too.
 const words=(page,sel)=>page.locator(sel).allInnerTexts(),chips='.tn-chips .tn-chip',more=page=>page.locator('.chip-quiet[aria-expanded]');
 const spots=page=>page.evaluate(async()=>(await document.fonts.ready,Object.fromEntries([...document.querySelectorAll('.tn-chip')].map(e=>[e.textContent,`${e.offsetLeft},${e.offsetTop},${e.offsetWidth}`]))));
 const rows=(page,sel)=>page.locator(sel).evaluateAll(async els=>(await document.fonts.ready,els).map(e=>e.getBoundingClientRect().top).sort((a,b)=>a-b).filter((y,i,all)=>!i||y-all[i-1]>8).length);
 const page=await open(390,844);await page.goto(base+'/');await page.locator(chips).nth(4).waitFor();
 assert.deepEqual(await words(page,chips),['All animals','Wild boar','Red deer','Fallow deer','Mouflon']);
 assert.equal(await more(page).innerText(),'3 more');assert.equal(await page.locator('.tn-chip-edit').count(),0);
 assert.equal(await rows(page,'.tn-chips > *'),2,'two rows, so the answer stays high');
 await more(page).tap();
 assert.deepEqual(await words(page,chips),['All animals',...names.en]);
 assert.equal(await more(page).innerText(),'Fewer');assert.equal(await page.locator('.tn-chip-edit').getAttribute('href'),'/settings#advice');
 // Picking moves no chip, picked or not; folding keeps the picked one in view.
 let before=await spots(page);
 for(const name of ['Fox','Red deer','Ibex','Ibex','Red deer'])await page.locator(chips,{hasText:name}).tap();
 assert.deepEqual(await spots(page),before,'a chip moved under the thumb');
 await more(page).tap();
 assert.deepEqual(await words(page,chips),['All animals','Wild boar','Red deer','Fallow deer','Fox'],'the picked animal is not folded away');
 assert.equal(await more(page).innerText(),'3 more');
 // Let go of, it keeps its place: a second tap on the same spot is the same animal.
 before=await spots(page);await page.locator(chips,{hasText:'Fox'}).tap();assert.deepEqual(await spots(page),before);
 await page.locator(chips,{hasText:'Fox'}).tap();await page.waitForFunction(()=>localStorage.getItem('gs_species_filter')==='["fox"]');
 await page.reload();await page.locator(chips).nth(4).waitFor();
 assert.equal(await page.locator(chips,{hasText:'Fox'}).getAttribute('aria-pressed'),'true','in view the next time too');
 // Never "1 more": it takes the room of the animal it hides.
 for(const [few,pick,shown,rest] of [[4,[],4,null],[5,[],3,'2 more'],[6,[],4,'2 more'],[6,['wild_boar','red_deer','fallow_deer','mouflon','ibex'],6,null],[7,['roe_deer','ibex','fox'],4,'3 more']]){
  await fresh(page,{few,pick});await page.locator(chips).nth(1).waitFor();
  const what=`${few} animals, ${pick.length} picked`;
  assert.equal(await page.locator(chips).count(),shown+1,what);
  assert.equal(await more(page).count()?await more(page).innerText():null,rest,what);
  assert.equal(await page.locator('.tn-chip-edit').count(),rest?0:1,what);
  for(const id of pick)assert.equal(await page.locator(chips,{hasText:names.en[ids.indexOf(id)]}).count(),1,`${id} is picked and in view`);
 }
 // The same room is held for the animals while they load: where to sit doesn't drop.
 for(const [width,lang] of [[320,'en'],[390,'en'],[390,'fi'],[390,'es']]){
  let come;const held=new Promise(r=>{come=r});
  await page.setViewportSize({width,height:844});await fresh(page,{lang,held});await page.locator('.tn-place').waitFor();
  assert.equal(await page.locator('.tn-chip').count(),0);
  const top=()=>page.locator('.tn-hero').evaluate(e=>{let y=0;for(;e;e=e.offsetParent)y+=e.offsetTop;return y}),was=await top();
  come();await page.locator('.tn-chip').first().waitFor();
  // Two rows are held; in a font a hair wider the smallest phone may need a third, 50 px.
  assert.equal(await top()-was,50*Math.max(0,await rows(page,'.tn-chips > *')-2),`the plan moved as the animals came, at ${width} px in ${lang}`);
 }
 page.now={lang:'en'};await page.evaluate(()=>{localStorage.gs_lang='en'});
 // A tablet or a computer has the room: nothing is folded there.
 await page.setViewportSize({width:1180,height:820});await fresh(page,{});await page.locator(chips).nth(7).waitFor();
 assert.deepEqual(await words(page,chips),['All animals',...names.en]);assert.equal(await more(page).count(),0);assert.equal(await page.locator('.tn-chip-edit').count(),1);
 await page.setViewportSize({width:390,height:844});

 // The map's Activity: every row of chips is taken from the map.
 const radios='.mode-chips [role=radio]';
 await page.goto(base+'/map?view=activity');await page.locator(radios).nth(1).waitFor();
 assert.deepEqual(await words(page,radios),['All animals','Wild boar','Red deer','Fallow deer','Mouflon']);assert.equal(await rows(page,'.mode-chips > *'),2);
 await more(page).tap();assert.deepEqual(await words(page,radios),['All animals',...names.en]);
 await page.getByRole('radio',{name:'Fox'}).tap();
 assert.deepEqual(await words(page,radios),['All animals','Wild boar','Red deer','Fallow deer','Fox'],'a choice folds the list: the answer is on the map');
 assert.equal(await page.getByRole('radio',{name:'Fox'}).getAttribute('aria-checked'),'true');
 await page.getByRole('radio',{name:'All animals'}).tap();
 assert.equal(await page.getByRole('radio',{name:'Fox'}).count(),1,'to go back and forth between');
 assert.deepEqual(page.asked.slice(-2),['fox','all']);
 await page.setViewportSize({width:390,height:664});await page.waitForFunction(()=>document.querySelectorAll('.mode-chips [role=radio]').length===2);
 assert.deepEqual(await words(page,radios),['All animals','Fox']);assert.equal(await more(page).innerText(),'6 more');
 assert.equal(await rows(page,'.mode-chips > *'),1,'one row on a short phone');
 await page.setViewportSize({width:1180,height:820});await page.waitForFunction(()=>document.querySelectorAll('.mode-chips [role=radio]').length===8);
 assert.equal(await more(page).count(),0,'nothing folded where there is room');

 // A camera's card: all its photos, a tap away.
 await page.setViewportSize({width:390,height:844});await page.goto(base+'/cameras');
 const all=page.getByRole('link',{name:'See all photos: Puesto de la Fuente Vieja norte'});await all.waitFor();
 assert.ok((await all.boundingBox()).height>=44);await all.tap();await page.waitForURL(/\/photos/);
 assert.equal(await page.locator('.photos-camera-choices').getByRole('button',{name:'Puesto de la Fuente Vieja norte'}).getAttribute('aria-pressed'),'true');

 };
 await Promise.all([...Object.keys(names).map(everyPage),folded()]);
 assert.deepEqual(errors,[]);console.log('PASS: seven pages and an animal’s photos at 390 and 320 px and on a phone on its side, in three languages, with nothing to scroll sideways but photos; Tonight’s list folded, picked, let go of and kept, never "1 more", its room held, all of it on a wide screen; the map’s list by the phone’s height; a camera’s photos from its card.');
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exit(1)});
