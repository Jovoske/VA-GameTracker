// Activity and Replay on the map, against fixtures: the View choice, circles and their
// filters, the card a tap opens, photos still being checked, a night played back with
// a likely path, no signal for the nights, the normal map coming back, a night that
// starts by itself when Tonight's "Play last night" opened it, visits at cameras that have
// no place on the map, and photos that stay on the map and off its buttons after a zoom or
// with the phone on its side. Run like map-and-stands.cjs (BASE_URL, PW_CHANNEL).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const channel=process.env.PW_CHANNEL??'msedge',base=process.env.BASE_URL||'http://127.0.0.1:5173';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader']});
 try {
 const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block',hasTouch:true,timezoneId:'Europe/Madrid',locale:'en-GB'});
 await page.addInitScript(()=>localStorage.setItem('gs_token','map-activity-fixture'));
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const tile=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
 await page.route(/ign\.es|idee\.es|catastro\.meh\.es|arcgisonline/,r=>r.fulfill({contentType:'image/png',body:tile}));
 // Two cameras 420 m apart (a sounder went from one to the other last night) and one far off.
 const ok={status:'ok',detail:'Reporting normally',producing:true,hours_since_report:1};
 const cam=(id,name,lat,lon)=>({id,name,lat,lon,battery_pct:80,signal_pct:60,last_report_at:new Date().toISOString(),health:ok,can_rename:true,latest:{image_id:'i-'+id,captured_at:new Date(Date.now()-3600e3).toISOString(),species_id:'wild_boar',label:'Wild boar'},new_count:0,last_night:[],last_night_status:'watched'});
 const cameras=[cam('c1','Charca',39.0951,-1.3622),cam('c2','Encinar',39.0921,-1.3651),cam('c3','Pinar',39.1010,-1.3700)];
 const data={conditions:{wind_dir_deg:315,wind_speed_kmh:12},airflow:{source:'synoptic',wind_dir_deg:315,wind_speed_kmh:12},zones:[],stands:[],safe_ground:{status:'ok',cells:[]},routes:[],scent_range_m:320,terrain_loaded:true};
 const row=(c,visits,watched,read,extra={})=>({camera_id:c.id,name:c.name,lat:c.lat,lon:c.lon,visits,watched_nights:watched,blind_nights:7-watched,checking_nights:0,nights_with:Math.min(visits,watched),per_night:watched?+(visits/watched).toFixed(2):null,peak:visits>1?'21–23':null,by_species:visits?[{species_id:'wild_boar',label:'Wild boar',visits}]:[],read,...extra});
 const activity=q=>({nights:+q.get('nights'),part:q.get('part'),hours:[18,8],species:q.get('species'),species_label:q.get('species')==='all'?null:'Wild boar',first_night:'2026-09-19',last_night:'2026-09-25',so_far:false,
  species_options:[{species_id:'wild_boar',label:'Wild boar',visits:9},{species_id:'red_deer',label:'Red deer',visits:2}],
  // At dawn last night's newest photos are still with the detector: working cameras, not counted yet.
  cameras:q.get('part')==='dawn'?[row(cameras[0],0,0,'Still checking last night’s photos.',{blind_nights:0,checking_nights:1}),row(cameras[1],0,0,'Still checking last night’s photos.',{blind_nights:0,checking_nights:1}),row(cameras[2],0,0,'Not counted: the camera may not have been working last night.',{blind_nights:1})]
   :q.get('species')==='red_deer'?[row(cameras[0],0,7,'No red deer on the 7 nights.'),row(cameras[1],0,7,'No red deer on the 7 nights.'),row(cameras[2],0,0,'Not counted: the camera wasn’t working on these nights.')]
   :[row(cameras[0],6,7,'Wild boar on 5 of 7 nights, mostly 21–23 h'),row(cameras[1],3,6,'Wild boar on 3 of 6 nights it was working, at 20:50, 21:30 and 22:10'),row(cameras[2],0,0,'Not counted: the camera wasn’t working on these nights.')]});
 const start='2026-09-25T18:00:00+02:00',at=(h,m)=>new Date(Date.parse(start)+((h-18+24)%24*60+m)*60e3).toISOString();
 const replay={night:'2026-09-25',start,end:'2026-09-26T08:00:00+02:00',
  visits:[{at:at(20,50),last_at:at(20,51),camera_id:'c2',species_id:'wild_boar',label:'Wild boar',group_size:4,frames:3,image_id:'v1'},{at:at(21,40),last_at:at(21,40),camera_id:'c1',species_id:'wild_boar',label:'Wild boar',group_size:4,frames:3,image_id:'v2'},{at:at(2,15),last_at:at(2,15),camera_id:'c1',species_id:'red_deer',label:'Red deer',group_size:2,frames:3,image_id:'v3'}],
  links:[{from_camera_id:'c2',to_camera_id:'c1',species_id:'wild_boar',label:'Wild boar',from_at:at(20,51),to_at:at(21,40)}]};
 const asked=[];let nightsDown=false,firstPhoto=null,role='member';
 const nights=[{night:'2026-09-25',visits:3,so_far:true},{night:'2026-09-24',visits:0,so_far:false}],other={...replay,visits:[],links:[]};
 await page.route('**/api/**',async route=>{
  const u=new URL(route.request().url());
  if(firstPhoto&&u.pathname==='/api/images/v1/thumb')await firstPhoto;
  if(/\/api\/images\/[^/]+\/(thumb|file)$/.test(u.pathname))return route.fulfill({contentType:'image/png',body:tile});
  if(route.request().method()!=='GET')return route.fulfill({json:{}});
  if(u.pathname.startsWith('/api/map/'))asked.push(u.pathname.slice(4)+u.search);
  if(u.pathname==='/api/map/replay/nights'&&nightsDown)return route.abort('internetdisconnected');
  const result=u.pathname==='/api/map/tonight'?data:u.pathname==='/api/map/cameras'?cameras:u.pathname==='/api/auth/me'?{id:'me',role}
   :u.pathname==='/api/map/activity'?activity(u.searchParams):u.pathname==='/api/map/replay/nights'?nights
   :u.pathname==='/api/map/replay'?(u.searchParams.get('night')==='2026-09-25'?replay:{...other,night:u.searchParams.get('night')}):undefined;
  return result===undefined?route.fulfill({status:404,json:{detail:'Not Found'}}):route.fulfill({json:result});
 });
 const features=src=>page.evaluate(async s=>(await window.__gsMap.getSource(s).getData()).features.length,src);
 await page.goto(base+'/map');
 await page.waitForFunction(()=>window.__gsMap&&window.__gsMap.loaded()&&document.querySelectorAll('.map-pin').length===3,null,{timeout:20000});

 // The View choice lives in the Map sheet; Activity draws a circle per camera it can vouch for.
 await page.getByRole('button',{name:'Map type, layers and tools'}).click();
 await page.getByRole('radiogroup',{name:'View'}).getByRole('radio',{name:'Activity'}).click();
 await page.locator('.mode-bar--activity').waitFor();
 await page.waitForTimeout(500);
 assert.equal(await features('activity'),2,'no circle for a camera that was not working');
 assert.ok(page.url().includes('view=activity'));
 assert.ok(asked.includes('/map/activity?species=all&part=all&nights=7'),'7 nights, all night, every animal by default');
 await page.getByRole('radio',{name:'Last night'}).click();await page.getByRole('radio',{name:/^Night/}).click();
 await page.getByRole('radiogroup',{name:'Which animal'}).getByRole('radio',{name:'Red deer'}).click();
 await page.getByText('No visits in this period.').waitFor();
 assert.equal(asked.at(-1),'/map/activity?species=red_deer&part=night&nights=1');
 // Photos still being checked are not cameras that weren't working: a faint ring each, and a pill that says so.
 await page.getByRole('radio',{name:/^Dawn/}).click();
 await page.getByText('Still checking last night’s photos. Look again in a few minutes.').waitFor();
 assert.equal(await page.getByText(/No camera was working/).count(),0);
 assert.equal(await features('activity'),2,'a ring at each camera whose photos are being checked');
 await page.getByRole('radio',{name:/^All night/}).click();await page.getByRole('radio',{name:'7 nights'}).click();
 await page.getByRole('radiogroup',{name:'Which animal'}).getByRole('radio',{name:'All animals'}).click();
 await page.waitForTimeout(400);
 // A tap on a circle reads it; Open camera is that camera's own sheet.
 const p=await page.evaluate(()=>{const m=window.__gsMap,pt=m.project([-1.3622,39.0951]),r=m.getCanvas().getBoundingClientRect();return{x:r.left+pt.x+10,y:r.top+pt.y+4}});
 await page.touchscreen.tap(p.x,p.y);
 await page.locator('.act-card').waitFor();
 assert.equal(await page.locator('.act-card-read').innerText(),'Wild boar on 5 of 7 nights, mostly 21–23 h');
 await page.locator('.act-card-numbers summary').click();
 assert.match(await page.locator('.act-card-numbers').innerText(),/6 visits over 7 nights it was working, 0\.9 a night\./,'never "one every 1 nights"');
 assert.equal(await page.locator('.map-windbar').count(),0,'no wind header over Activity');
 await page.getByRole('button',{name:'Open camera'}).click();
 await page.locator('.bsheet[aria-label="Camera: Charca"]').waitFor();
 assert.equal(await page.locator('.mode-bar').count(),0,'the bar steps aside for the sheet');
 await page.keyboard.press('Escape');await page.locator('.mode-bar--activity').waitFor();

 // Replay with no signal for the nights: the error and Try again, nothing that says it is still loading.
 nightsDown=true;
 await page.getByRole('button',{name:'Map type, layers and tools'}).click();
 await page.getByRole('radiogroup',{name:'View'}).getByRole('radio',{name:'Replay'}).click();
 await page.getByText('No signal, so the nights didn’t load.').waitFor();
 const bar=await page.locator('.mode-bar--replay').innerText();
 assert.ok(!/Loading/.test(bar),'no loading words beside the error: '+bar);
 assert.match(bar,/Nights didn’t load/);
 nightsDown=false;await page.getByRole('button',{name:'Try again'}).click();
 // Last night by default (still going before 08:00, so "so far"), a tick per visit, the hours off the clock.
 await page.waitForFunction(()=>document.querySelectorAll('.replay-ticks i').length===3);
 assert.match(await page.locator('.replay-night select option').first().innerText(),/^Last night \(so far\) · /);
 assert.deepEqual(await page.locator('.replay-hours span').allInnerTexts(),['18','21','00','03','06','08']);
 // The thumb is a pseudo-element, out of reach of getComputedStyle: read its rule.
 const thumb=await page.evaluate(()=>{for(const sheet of document.styleSheets){let rules;try{rules=[...sheet.cssRules]}catch{continue}
  const r=rules.find(x=>x.selectorText?.includes('::-webkit-slider-thumb')&&x.style.width);if(r)return [r.style.width,r.style.height]}});
 assert.deepEqual(thumb,['44px','44px'],'a glove-sized handle');
 assert.equal(await features('activity'),0,'the circles go with Activity');
 assert.equal(await page.locator('.replay-now strong').innerText(),'18:00');
 const range=page.locator('.replay-track input[type=range]');
 await range.focus();for(let i=0;i<170;i++)await page.keyboard.press('ArrowRight');// 20:50
 await page.waitForTimeout(200);
 assert.equal(await page.locator('.map-pop').count(),1);assert.equal(await features('replay-links'),0,'no path before the second visit');
 for(let i=0;i<55;i++)await page.keyboard.press('ArrowRight');// 21:45
 await page.waitForTimeout(200);
 assert.equal(await page.locator('.replay-now strong').innerText(),'21:45');
 assert.equal(await features('replay-links'),2,'shaft and head of the likely path');
 assert.match(await page.locator('.replay-note').innerText(),/Likely went this way: a guess/);
 await page.getByRole('button',{name:'Back 5 minutes'}).click();
 assert.equal(await page.locator('.replay-now strong').innerText(),'21:40');
 await page.getByRole('radio',{name:/^60×/}).click();await page.getByRole('button',{name:'Play',exact:true}).click();
 await page.waitForTimeout(1200);await page.getByRole('button',{name:'Pause',exact:true}).click();
 assert.ok(await page.locator('.replay-now strong').innerText()>'22:', 'the clock runs at an hour a second');
 await page.locator('.replay-night select').selectOption('2026-09-24');
 await page.getByText('No animals passed a camera that night.').waitFor();
 // Leaving Replay restores the normal map.
 await page.getByRole('button',{name:'Close replay, back to the camera photos'}).click();
 await page.waitForTimeout(300);
 assert.ok(!page.url().includes('view='));
 assert.equal(await page.locator('.map-pop').count(),0);assert.equal(await features('replay-links'),0);
 assert.ok(await page.locator('.map-callout').first().isVisible(),'camera photos are back');

 // From Tonight the night plays by itself: from ten minutes before the first animal, not
 // from 18:00. That once: reloaded, or come back to, the map stands still.
 const clock=page.locator('.replay-now strong'),still=page.getByRole('button',{name:'Play',exact:true}),runs=page.getByRole('button',{name:'Pause',exact:true});
 await page.goto(base+'/map?view=replay&play=1');
 await runs.waitFor({timeout:20000});assert.ok(await clock.innerText()>='20:40',await clock.innerText());
 await page.locator('.map-pop',{hasText:'Wild boar'}).waitFor({timeout:5000});
 assert.equal(new URL(page.url()).search,'?view=replay');
 await runs.click();await page.reload();
 await page.waitForFunction(()=>document.querySelectorAll('.replay-ticks i').length===3&&window.__gsMap?.loaded(),null,{timeout:20000});await page.waitForTimeout(700);
 assert.equal(await clock.innerText(),'18:00');assert.equal(await still.count(),1);
 // The first photo is slow to come, and the hunter moves the clock themself: it stays there.
 let come;firstPhoto=new Promise(r=>{come=r});
 await page.goto(base+'/map?view=replay&play=1');
 await page.waitForFunction(()=>document.querySelectorAll('.replay-ticks i').length===3&&window.__gsMap?.loaded(),null,{timeout:20000});
 await page.locator('.replay-track input[type=range]').focus();for(let i=0;i<5;i++)await page.keyboard.press('ArrowRight');
 assert.equal(await clock.innerText(),'18:05');
 come();await page.waitForTimeout(700);
 assert.equal(await clock.innerText(),'18:05');assert.equal(await still.count(),1,'and nothing starts under their hand');

 // Two cameras without a place on the map: one far off the estate by mistake, one never
 // placed. Their visits play like the others, named at the map's edge; the message about
 // the wrong place stays with the ordinary map.
 role='admin';cameras.push(cam('c4','Norte',52.1,5.1),cam('c5','Sur',null,null));
 const far=page.getByText('Norte is not in view: its position is far outside the estate.');
 const visit=(id,camera_id,from,to,label,group_size=1)=>({at:from,last_at:to,camera_id,species_id:'x',label,group_size,frames:1,image_id:id});
 replay.visits.splice(1,0,visit('v4','c4',at(21,0),at(22,20),'Roe deer',2),visit('v5','c5',at(21,5),at(21,5),'Fox'));
 replay.links.push({from_camera_id:'c1',to_camera_id:'c4',species_id:'wild_boar',label:'Wild boar',from_at:at(21,41),to_at:at(21,50)});
 other.visits=[visit('v6','c5',at(23,0),at(23,0),'Fox')];nights[0].visits=5;nights[1].visits=1;
 await page.goto(base+'/map');await far.waitFor({timeout:20000});
 await page.waitForFunction(()=>window.__gsMap?.loaded()&&document.querySelectorAll('.map-pin').length===4,null,{timeout:20000});await page.waitForTimeout(400);
 const zoom=()=>page.evaluate(()=>window.__gsMap.getZoom()),whole=await zoom();
 await page.goto(base+'/map?view=replay');
 await page.waitForFunction(()=>document.querySelectorAll('.replay-ticks i').length===5&&window.__gsMap?.loaded(),null,{timeout:20000});await page.waitForTimeout(700);
 assert.equal(await far.count(),0);
 assert.equal(await page.locator('.replay-now span').innerText(),'0 of 5 visits');
 assert.match(await page.locator('.replay-note').innerText(),/2 visits at cameras not on the map\./);
 assert.ok(await zoom()>whole+.2,'closer than the whole estate: '+await zoom()+' after '+whole);
 const edge=async()=>(await page.locator('.map-pop--apart').allInnerTexts()).map(x=>x.replace(/\s+/g,' ').trim());
 const setClock=async(h,m)=>{await page.locator('.replay-track input[type=range]').fill(String((h-18+24)%24*60+m));await page.waitForTimeout(150)};
 await setClock(20,59);assert.deepEqual(await edge(),[]);assert.equal(await page.locator('.replay-apart').count(),0,'no heading over nothing');
 // With the clock standing still a zoom, or the phone turned on its side, leaves no photo
 // off the map or on a button; where no side of its camera is free it moves over, and its
 // point stays at the camera.
 const view=await page.evaluate(()=>({center:window.__gsMap.getCenter(),zoom:window.__gsMap.getZoom()}));
 const encinarAt=(x,y)=>page.evaluate(([x,y])=>{const m=window.__gsMap,c=m.getCanvas(),at=m.project([-1.3651,39.0921]);m.jumpTo({center:m.unproject([c.clientWidth/2+at.x-x,c.clientHeight/2+at.y-y])})},[x,y]);
 const photo=async()=>{
  await page.waitForFunction(()=>!window.__gsMap.isMoving());await page.waitForTimeout(150);
  return page.evaluate(()=>{const m=window.__gsMap,box=e=>e.getBoundingClientRect(),pop=document.querySelector('.map-pop[aria-label*="Encinar"]'),card=pop.firstElementChild;card.getAnimations().forEach(a=>a.finish());
   const a=box(card),map=box(m.getCanvas()),covers=[...document.querySelectorAll('.map-fab, .map-pop-card, .replay-apart > p')].filter(b=>{const r=box(b);return b!==card&&a.left<r.right&&r.left<a.right&&a.top<r.bottom&&r.top<a.bottom}).map(b=>b.getAttribute('aria-label')??b.textContent);
   if(a.left<map.left||a.right>map.right||a.top<map.top||a.bottom>map.bottom)covers.push('the edge of the map');
   return {side:pop.dataset.side,covers,point:Math.abs(a.left+card.clientLeft+parseFloat(getComputedStyle(card,'::after').left)-map.left-m.project([-1.3651,39.0921]).x)<2}})};
 const high=await page.evaluate(()=>window.__gsMap.getCanvas().clientHeight);
 await encinarAt(195,high/2-108);assert.deepEqual(await photo(),{side:'above',covers:[],point:true});
 await page.getByRole('button',{name:'Zoom in'}).click();assert.deepEqual(await photo(),{side:'below',covers:[],point:true},'closer, there is no room above the camera');
 await page.getByRole('button',{name:'Zoom out'}).click();assert.deepEqual(await photo(),{side:'above',covers:[],point:true});
 await encinarAt(195,high/2-60);await page.setViewportSize({width:844,height:390});assert.deepEqual((await photo()).covers,[],'on its side');
 await page.setViewportSize({width:390,height:844});assert.deepEqual((await photo()).covers,[],'and upright again');
 for(const [x,y] of [[300,335],[300,360],[312,380]]){await setClock(20,59);await encinarAt(x,y);await setClock(21,6);assert.deepEqual((await photo()).covers,[],`beside the photos at the edge, ${x} ${y}`)}
 // Two cameras close together, beside the buttons: the newer photo takes the one free side.
 await page.getByRole('radio',{name:/^60×/}).click();await setClock(20,59);
 await page.evaluate(()=>window.__gsMap.jumpTo({zoom:11}));await encinarAt(300,150);await setClock(21,45);
 const second=await photo();assert.deepEqual([second.covers,second.point],[[],true],'beside the buttons and a newer photo: '+second.side);
 await page.getByRole('radio',{name:/^10×/}).click();await page.evaluate(v=>window.__gsMap.jumpTo(v),view);await setClock(20,59);
 await setClock(21,6);assert.deepEqual(await edge(),['Roe deer ×2 21:00 · Norte','Fox 21:05 · Sur']);
 assert.equal(await page.locator('.replay-apart > p').innerText(),'Not on the map');
 // Nothing covers anything: the visit at its camera, the two at the edge, the round buttons, the map's makers.
 const boxes=await page.locator('.map-pop-card, .replay-apart > p, .map-fabs--left .map-fab, .map-fabs--right .map-fab, .maplibregl-ctrl-attrib').evaluateAll(els=>els.map(e=>{const r=e.getBoundingClientRect();return {what:e.className.split(' ')[0]+' '+e.textContent.trim().slice(0,20),l:r.left,t:r.top,r:r.right,b:r.bottom}}));
 for(const [i,a] of boxes.entries())for(const b of boxes.slice(i+1))assert.ok(a.r<=b.l||b.r<=a.l||a.b<=b.t||b.b<=a.t,`${a.what} covers ${b.what}`);
 // A visit stays as long as the animals did, and half an hour more.
 await setClock(22,15);assert.deepEqual(await edge(),['Roe deer ×2 21:00 · Norte'],'they were there until 22:20');
 assert.equal(await features('replay-links'),2,'no path to a camera without a place');
 await setClock(22,49);assert.equal((await edge()).length,1);await setClock(22,51);assert.deepEqual(await edge(),[]);
 // A tap stops the night and opens the photo.
 await setClock(21,0);await page.getByRole('button',{name:'Play',exact:true}).click();
 await page.getByRole('button',{name:'Roe deer ×2 at Norte, 21:00. Open photo.'}).click();
 await page.locator('.ov.lb[data-open="true"]').waitFor();
 assert.match(await page.locator('.ov.lb').innerText(),/Norte/);assert.equal(await page.locator('.lb-count > :not([data-off])').innerText(),'2 of 5');
 await page.getByRole('button',{name:'Back to the replay'}).click();await page.locator('.ov.lb').waitFor({state:'detached'});
 assert.equal(await still.count(),1,'and it waits');
 // A night with visits at such cameras only is not a night without animals.
 await page.locator('.replay-night select').selectOption('2026-09-24');
 await page.waitForFunction(()=>document.querySelectorAll('.replay-ticks i').length===1);
 assert.equal(await page.getByText('No animals passed a camera that night.').count(),0);assert.ok(await still.isEnabled());
 await setClock(23,0);assert.deepEqual(await edge(),['Fox 23:00 · Sur']);
 assert.deepEqual(errors,[]);console.log('PASS: View choice, activity circles only where the camera was watching, filters in the request, empty period, photos still being checked, tap a circle, rate words, open camera and back, no wind header, replay nights offline, last night so far, hours off the clock, 44 px handle, replay ticks, pops, likely path after the second visit, −5 min, play at 60×, empty night, leaving restores the map, last night starting by itself, once, when Tonight asked for it, visits at cameras without a place on the map named at its edge, and photos off the buttons after a zoom, on its side and beside the buttons.');
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exit(1)});
