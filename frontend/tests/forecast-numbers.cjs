// Plan items 9-11 against fixtures: Tonight reads visits (photos behind the fold), the
// hour chart's green band is the headline's Best hours, the footnote counts the nights
// the cameras were sending photos, the track record is graded per verdict, a camera left
// out of the ranking says so, the places are judged on the last nights with what they
// are usually like in a list of its own ("Busiest spots over the year"), and the last seven
// nights stand against the weeks before them in a chart (the visits themselves when
// there is too little to compare); Insights states a weather finding only when it beat the
// shuffle test, reads the makeup in visits and pages a class's photos; an admin can
// retire a camera and a member can't.
// Run like map-and-stands.cjs (BASE_URL, PW_CHANNEL).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const channel=process.env.PW_CHANNEL??'msedge',base=process.env.BASE_URL||'http://127.0.0.1:5173';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader']});
 const errors=[];
 try {
 const tile=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
 const ago=h=>new Date(Date.now()-h*3600e3).toISOString();
 const win={start_hour:21,end_hour:0};
 let plan={
  verdict:'BEST_ODDS',changed:{kind:'none',camera:null,text:'Nothing changed. Much the same as the last few nights.'},
  wind:{status:'unknown',text:'No wind forecast tonight.',is_advice:false},
  calibration:{available:true,n_evaluated:40,statement:'x',lines:['Good chance: animals came 7 of 9 times.','Little chance: animals came 1 of 12 times.']},
  recommended:{camera:'Charca',camera_id:'c1',species:'Wild boar',runner_up:null,probability:0.7,best_window:win,expect:'Sow + piglets',
   classes:[{label:'Sow + piglets',visits:12,photos:120},{label:'Boar',visits:1,photos:3}],nights_present:9,active_nights:14,overall_present:21,overall_nights:30,visits:13,photos:123,
   reason:'Wild boar seen on 9 of the last 14 nights at this camera.',caveat:'The camera watches all night.'},
  conditions:{moon_phase:'New Moon',moon_illum:4,darkness_minutes:720,wind_dir_deg:null,wind_speed_kmh:null},
  factors:[{text:'Seen about as often lately as usual. Overall: 21 of 30 nights.',impact:'•'}],
  where:[{camera:'Charca',camera_id:'c1',species:'Wild boar',verdict:'BEST_ODDS',probability:0.64,nights_present:9,active_nights:14,overall_present:21,overall_nights:30,visits:13,photos:123,best_window:win,classes:[{label:'Sow + piglets',visits:12,photos:120},{label:'Roe deer',visits:30,photos:31}]}],
  // Vega watched twelve of the last fourteen nights; Loma none of them.
  alternates:[{camera:'Vega',camera_id:'c3',species:'Red deer',verdict:'QUIET',nights_present:1,active_nights:12},
   {camera:'Loma',camera_id:'c2',species:'Wild boar',verdict:'NO_DATA',nights_present:0,active_nights:0}],
  // The waterhole was the busiest place of the year and has seen nothing lately: it
  // leads this list, not the answer.
  lately_nights:14,overall:[{camera:'MP14-waterhole',camera_id:'c4',species:'Red deer',nights_present:75,active_nights:133},
   {camera:'Charca',camera_id:'c1',species:'Wild boar',nights_present:21,active_nights:30}],
  alerts:[{camera:'PL07',camera_id:'c7',status:'offline',detail:'No check-in for 480h. No photos for 20 days, so it is left out of tonight’s ranking',ranked:false}],
  // Eight weeks, oldest first. The third had too few nights to compare; in the last the
  // cameras saw 62% more than they usually do, and Loma is too new to be compared.
  activity:{week_nights:7,this:{why:null,pct:62,tone:'more',quieter:6,busier:0,of:6},too_new:['Loma'],weeks:[
   ['2026-10-18','2026-10-24',31,14,2,0.84],['2026-10-25','2026-10-31',44,14,2,1.18],['2026-11-01','2026-11-07',9,3,1,null,'few_nights'],
   ['2026-11-08','2026-11-14',52,21,3,0.92],['2026-11-15','2026-11-21',70,26,4,0.71],['2026-11-22','2026-11-28',118,33,5,1.04],
   ['2026-11-29','2026-12-05',131,35,5,0.9],['2026-12-06','2026-12-12',1240,38,6,1.62]]
   .map(([from,to,visits,nights,cameras,level,why=null])=>({from,to,visits,nights,cameras,compared:cameras,level,why}))},
  exposure:{excluded_nights:2,note:'2 nights at Charca left out: photos not checked yet.'},nights_of_data:30,freshness:null};
 // The busiest hours of the whole day are 03-06; the plan's are 21-00.
 const overview={totals:{sightings:100,empty:5,nights:30,cameras:1},by_hour:Array.from({length:24},(_,h)=>({hour:h,count:h>=3&&h<6?30:h>=21?10:1})),
  by_camera:[{id:'c1',name:'Charca',sightings:100}],by_species:[{species:'Wild Boar',count:100}],best_window:{start_hour:3,end_hour:6,share_pct:60}};
 const bars=(lo,mid,hi)=>[{label:'low',rate:lo,days:20,min:0,max:30},{label:'mid',rate:mid,days:20,min:31,max:70},{label:'high',rate:hi,days:20,min:71,max:100}];
 // Wind: the middle bar is the tallest, but only still air against wind was tested
 // (R3BE-2). Rain: dry nights against wet ones, two bars. Cloud: too few cloudy nights.
 const patterns={nights:60,tested:true,shuffles:200,range:['2026-08-01','2026-09-26'],scopes:[{key:'all',label:'All animals',total_nights:60,sightings:180,status:{moon_illum:'ok',temp:'ok',wind:'ok',rain:'ok',cloud:'no_spread',pressure:'unavailable'},
  drivers:[{factor:'Moonlight',key:'moon_illum',sample_nights:60,buckets:bars(4.1,2.9,1.2),beats_chance:true,favours_high:false},{factor:'Temperature',key:'temp',sample_nights:60,buckets:bars(2.0,3.1,2.4),beats_chance:false,favours_high:true},
   {factor:'Wind',key:'wind',sample_nights:60,buckets:bars(0.3,2.4,2.0),beats_chance:true,favours_high:true},
   {factor:'Rain',key:'rain',sample_nights:60,buckets:[{label:'low',rate:2.1,days:52,min:0,max:0},{label:'high',rate:4.0,days:8,min:0.2,max:6}],beats_chance:false,favours_high:true}]}]};
 const insights={outlook:[],correlations:[{kind:'time',statement:'The cameras are busiest between 21:00 and midnight.',strength:0.4,sample:120}],
  composition:[{label:'Sow + piglets',count:12,visits:12,photos:120,top_camera:'Charca'}]};
 const classPhotos=Array.from({length:130},(_,i)=>({image_id:`s${i}`,file_url:`/api/images/s${i}/file`,captured_at:ago(i+1),camera:'Charca',group_size:5}));
 let role='admin';const patches=[];
 const camera={id:'c1',name:'Charca',provider_name:null,name_is_custom:false,can_rename:true,battery_pct:80,battery_level:null,signal_pct:60,model:'FLEX',image_count:10,empty_count:2,last_capture:ago(1),last_report_at:ago(1),
  photo_count:null,photo_limit:null,plan_name:null,cycle_end:null,sd_used_mb:null,sd_total_mb:null,retired_at:null,health:{status:'ok',detail:'Reporting normally',producing:true,credits_left:null,hours_since_report:1}};
 const newPage=async()=>{
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block',hasTouch:true,timezoneId:'Europe/Madrid',locale:'en-GB'});
  await page.addInitScript(()=>localStorage.setItem('gs_token','forecast-numbers-fixture'));
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',async route=>{
   const req=route.request(),u=new URL(req.url()),p=u.pathname,json=b=>route.fulfill({contentType:'application/json',body:JSON.stringify(b)});
   if(/\/thumb$|\/file$/.test(p))return route.fulfill({contentType:'image/png',body:tile});
   if(p==='/api/auth/me')return json({id:'u1',email:'owner@x.local',role});
   if(p==='/api/forecast/tonight')return json({...plan,generated_at:new Date().toISOString()});
   if(p==='/api/analytics/overview')return json(overview);
   if(p==='/api/alerts')return json([]);
   if(p==='/api/species')return json([{id:'wild_boar',common_name:'Wild boar',huntable:true,detections:100}]);
   if(p==='/api/sits/mine')return json({live:[],to_report:[]});
   if(p==='/api/insights')return json(insights);
   if(p==='/api/insights/patterns')return json(patterns);
   if(p==='/api/insights/class'){
    const before=u.searchParams.get('before'),from=before?classPhotos.findIndex(x=>x.captured_at===before)+1:0,page=classPhotos.slice(from,from+120),last=page.at(-1),more=from+120<classPhotos.length;
    return json({items:page,next_before:more?last.captured_at:null,next_before_id:more?last.image_id:null});
   }
   if(p==='/api/cameras')return json([camera]);
   if(/\/api\/cameras\/c1\/images/.test(p))return json([]);
   if(p==='/api/cameras/c1/retired'){const body=JSON.parse(req.postData());patches.push(body);camera.retired_at=body.retired?new Date().toISOString():null;
    camera.health=body.retired?{status:'retired',detail:'Retired',producing:false,credits_left:null,hours_since_report:1}:{status:'ok',detail:'Reporting normally',producing:true,credits_left:null,hours_since_report:1};
    return json({id:'c1',name:'Charca',retired_at:camera.retired_at})}
   return json({});
  });
  return page;
 };

 // ── Tonight
 let page=await newPage();
 await page.goto(base+'/');
 await page.locator('.tn-verdict-label').waitFor();
 const hero=await page.locator('.tn-verdict').innerText();
 assert.match(hero,/Sow \+ piglets\s*12 visits/);assert.match(hero,/Boar\s*1 visit\b/);assert.doesNotMatch(hero,/×/);
 assert.match(hero,/^Best spot tonight\s*Good chance\s*Charca\s/,'what the card answers, how good it is, then the place');
 assert.match(hero,/Seen at Charca in the last 14 nights/);assert.match(hero,/Why Charca/);
 assert.match(hero,/2 nights at Charca left out: photos not checked yet\./);
 assert.doesNotMatch(hero,/The camera watches all night|cameras were sending photos/,'no line that is the same every night');
 // The other places by their last nights; the year in a list of its own, under them.
 assert.match(hero,/Next best spots\s*Vega\s*Little chance\s*Red deer · Seen on 1 of the last 14 nights \(2 nights missing\)\s*Loma\s*Too few nights\s*Wild boar · Seen on 0 of the last 14 nights \(14 nights missing\)/);
 const year=page.locator('#tn-overall-h').locator('..');
 assert.match(await year.innerText(),/Busiest spots over the year\s*MP14-waterhole\s*Red deer · Seen on 75 of 133 nights\s*Charca\s*Wild boar · Seen on 21 of 30 nights\s*Up to a year back, nights with photos only\. Tonight’s plan uses just the last 14 nights\./);
 assert.ok((await year.boundingBox()).y>(await page.locator('.tn-verdict').boundingBox()).y,'tonight first, the year after it');
 const cams=await page.locator('#tn-cams-h').locator('..').innerText();
 assert.match(cams,/left out of tonight’s ranking/);assert.doesNotMatch(cams,/ranked on what they saw/);
 // The week against the weeks before it: this week in words, each week a bar against
 // "usual", this week's the only one in the accent, a week that can't be compared no bar.
 const weeks=page.locator('#tn-weeks-h').locator('..');
 const wk=await weeks.innerText();
 assert.match(wk,/Activity this week\s*Last 7 days\s*62% more visits than usual\s*Busier than each of the 6 weeks before\.\s*Usual/);
 assert.match(wk,/6 Dec to 12 Dec\s*1,240 visits · 6 cameras/);
 assert.match(wk,/“Usual” is what the same cameras see in an average week\. Days without photos are left out\.\s*Too new to compare: Loma\.$/);
 const cols=await weeks.locator('.aw-col').evaluateAll(cs=>cs.map(c=>{const b=c.querySelector('.aw-bar');return {label:c.getAttribute('aria-label'),pressed:c.getAttribute('aria-pressed'),bar:b?getComputedStyle(b).backgroundColor:null,h:b?b.offsetHeight:0}}));
 assert.equal(cols.length,8);
 assert.deepEqual(cols.map(c=>c.pressed),['false','false','false','false','false','false','false','true'],'this week is the one read first');
 assert.equal(cols[2].bar,null,'a week that cannot be compared has no bar');assert.equal(cols[2].label,'1 Nov to 7 Nov: Too few days with photos to compare');
 assert.equal(cols.filter(c=>c.bar===cols[7].bar).length,1,'only this week wears the accent');
 assert.ok(cols[7].h>cols[1].h&&cols[1].h>cols[4].h,'a bar is as tall as its week against usual');
 assert.deepEqual(await weeks.locator('.aw-value').allInnerTexts(),['+62%'],'one figure, on this week');
 assert.equal(cols[4].label,'15 Nov to 21 Nov: 29% fewer visits than usual');assert.equal(cols[5].label,'22 Nov to 28 Nov: About as many visits as usual');
 // The dashed line is "usual": level 1 of a scale that tops out at this week's 1.62.
 const usual=await weeks.locator('.aw-plot').evaluate(p=>{const l=p.querySelector('.aw-line').getBoundingClientRect(),r=p.getBoundingClientRect();return (r.bottom-l.top)/r.height});
 assert.ok(Math.abs(usual-1/1.62)<0.03,`the line sits at usual, not ${usual}`);
 // A tap on a week says what it was made of; the headline stays this week's.
 await weeks.locator('.aw-col').nth(4).click();
 assert.match(await weeks.locator('.aw-detail').innerText(),/15 Nov to 21 Nov\s*29% fewer visits than usual\s*70 visits · 4 cameras/);
 assert.deepEqual(await weeks.locator('.aw-value').allInnerTexts(),['-29%','+62%'],'and one on the week tapped');assert.equal(await weeks.locator('.aw-headline').innerText(),'62% more visits than usual');
 await weeks.getByText('Week by week').click();
 const rows=await weeks.locator('.aw-table tbody tr').evaluateAll(rs=>rs.map(r=>[...r.children].map(c=>c.textContent).join('|')));
 assert.equal(rows[0],'6 Dec|1,240|6|38|+62%');assert.equal(rows[5],'1 Nov|9|1|3|–');assert.equal(rows.length,8);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),0,'the chart and its table fit the phone');
 assert.deepEqual(await page.locator('.tn-details > summary').allInnerTexts(),['All cameras tonight','How often the plan was right','Visits by hour, camera and animal'],'each fold says what is in it');
 for(const s of await page.locator('.tn-details > summary').all())await s.click();
 const fold=await page.locator('.tn-folds').innerText();
 assert.match(fold,/42 visits: Sow \+ piglets 12, Roe deer 30/);assert.match(fold,/A visit is one arrival/);
 assert.match(fold,/Charca\s*Good chance\s*Wild boar · Seen on 9 of the last 14 nights\s/);
 assert.match(fold,/Good chance: animals came 7 of 9 times\.\s*Little chance: animals came 1 of 12 times\./);
 const greens=await page.$$eval('.tn-bars-y .bar-y',b=>b.map(x=>getComputedStyle(x).backgroundColor));
 const green=greens.map((c,h)=>c===greens[21]?h:null).filter(h=>h!==null);
 assert.deepEqual(green,[21,22,23],'the green band is the headline best hours, not 03-06');
 await page.close();
 // A plan kept from before the ranking counted the last nights: its counts are over
 // the year, and it says them as it did; it has no list of the year to show.
 const newer=plan;
 plan={...plan,lately_nights:undefined,overall:undefined,activity:undefined,alternates:[{camera:'Vega',camera_id:'c3',species:'Red deer',verdict:'QUIET',nights_present:4,active_nights:40}]};
 page=await newPage();
 await page.goto(base+'/');
 await page.locator('.tn-verdict-label').waitFor();
 const kept=await page.locator('.tn-verdict').innerText();
 assert.match(kept,/Vega\s*Little chance\s*Red deer · Seen on 4 of 40 nights/);assert.doesNotMatch(kept,/· Seen on \d+ of the last/);
 assert.equal(await page.locator('#tn-overall-h').count(),0,'and no list of the year');
 assert.equal(await page.locator('#tn-weeks-h').count(),0,'a plan from before the chart has none');
 await page.close();
 plan=newer;
 // A rare animal (the plan narrowed to ibex, at the one camera that has had one): no
 // week can be compared with usual, so the same bars are the visits themselves.
 plan={...plan,activity:{week_nights:7,this:{why:'few_visits'},too_new:[],weeks:[[0,7],[1,7],[0,7],[0,0],[2,6],[0,7],[1,7],[3,7]]
  .map(([visits,nights],i)=>({...newer.activity.weeks[i],visits,nights,cameras:nights?1:0,compared:nights?1:0,level:null,why:nights?'few_visits':'no_photos'}))}};
 page=await newPage();
 await page.goto(base+'/');
 await page.locator('.tn-verdict-label').waitFor();
 const rare=page.locator('#tn-weeks-h').locator('..');
 const rareText=await rare.innerText();
 assert.match(rareText,/Activity this week\s*Last 7 days\s*3 visits\s*Visits in 3 of the 6 weeks before\./);
 assert.match(rareText,/6 Dec to 12 Dec\s*3 visits · 1 camera/);
 assert.match(rareText,/Week by week\s*Days without photos are left out\.$/);
 assert.doesNotMatch(rareText,/Too few visits to compare|“Usual” is/);
 assert.equal(await rare.locator('.aw-line, .aw-usual').count(),0,'no "usual" to read the bars against');
 const rcols=await rare.locator('.aw-col').evaluateAll(cs=>cs.map(c=>{const b=c.querySelector('.aw-bar');return {label:c.getAttribute('aria-label'),bar:b?getComputedStyle(b).backgroundColor:null,h:b?b.offsetHeight:0}}));
 assert.equal(rcols.length,8);
 assert.equal(rcols[7].label,'6 Dec to 12 Dec: 3 visits');assert.equal(rcols[0].label,'18 Oct to 24 Oct: No visits');
 assert.equal(rcols[3].label,'8 Nov to 14 Nov: No camera sent photos');assert.equal(rcols[3].bar,null,'a week with no photos has no bar');
 assert.ok(rcols[7].h>rcols[4].h&&rcols[4].h>rcols[1].h&&rcols[1].h>rcols[0].h&&rcols[0].h<=2,'a bar is as tall as its visits, a week with none a tick');
 assert.equal(rcols.filter(c=>c.bar===rcols[7].bar).length,1,'only this week wears the accent');
 assert.deepEqual(await rare.locator('.aw-value').allInnerTexts(),['3']);
 await rare.locator('.aw-col').nth(4).click();
 assert.match(await rare.locator('.aw-detail').innerText(),/^15 Nov to 21 Nov\s*2 visits · 1 camera$/);
 assert.deepEqual(await rare.locator('.aw-value').allInnerTexts(),['2','3']);
 await rare.locator('.aw-col').nth(3).click();
 assert.match(await rare.locator('.aw-detail').innerText(),/^8 Nov to 14 Nov\s*No camera sent photos\s*0 visits$/);
 await rare.getByText('Week by week').click();
 assert.deepEqual(await rare.locator('.aw-table thead th').allInnerTexts(),['Week from','Visits','Cameras','Days counted']);
 assert.equal(await rare.locator('.aw-table tbody tr').first().evaluate(r=>[...r.children].map(c=>c.textContent).join('|')),'6 Dec|3|1|7');
 await page.close();
 plan=newer;
 plan={...plan,verdict:'NO_DATA',reason:'No sightings yet.',recommended:undefined,where:[],factors:[],alternates:[],overall:[],alerts:[],exposure:undefined,nights_of_data:0,
  activity:{week_nights:7,this:{why:'new'},too_new:['Charca'],weeks:plan.activity.weeks.map((w,i)=>i<7?{...w,visits:0,nights:0,cameras:0,compared:0,level:null,why:'no_photos'}:{...w,visits:14,nights:5,cameras:1,compared:0,level:null,why:'new'})}};
 page=await newPage();
 await page.goto(base+'/');
 await page.getByText('No sightings yet.').waitFor();
 assert.equal(await page.getByText(/From 1 nights/).count(),0);
 // Nothing to compare yet: the words say so, and no empty plot is drawn.
 assert.match(await page.locator('#tn-weeks-h').locator('..').innerText(),/Cameras too new to compare\s*6 Dec to 12 Dec\s*14 visits · 1 camera/);
 assert.equal(await page.locator('.aw-plot, .aw-table').count(),0);
 await page.close();

 // ── Insights
 page=await newPage();
 await page.goto(base+'/insights');
 await page.locator('.insights-findings li',{hasText:'More animals on a dark moon than on a bright moon.'}).waitFor();
 const found=await page.locator('.insights-weather .insights-findings li').allInnerTexts();
 // Said as what was tested, the two ends; never the middle bar, though it is tallest.
 assert.deepEqual(found,['More animals when it is windy than when the wind is light.','More animals on a dark moon than on a bright moon.']);
 const weather=await page.locator('.insights-weather').innerText();
 assert.doesNotMatch(weather,/middling|half-lit|mild nights|broken cloud/,'the untested middle is never a finding');
 assert.doesNotMatch(weather,/More animals on (cool|mild|warm) nights/,'an untested difference is not a finding');
 assert.match(weather,/held up when the same nights were shuffled 200 times/);
 await page.locator('.insights-weather summary',{hasText:'Wind, pressure, moon and more, one by one'}).click();
 const cards=Object.fromEntries(await page.$$eval('.weather-card',cs=>cs.map(c=>[c.querySelector('h3').textContent,c.querySelector('.weather-takeaway').textContent])));
 assert.equal(cards['Wind'],'More visits when it is windy than when the wind is light');
 assert.equal(cards['Temperature'],'Could be chance');
 assert.equal(cards['Air pressure'],'Weather history unavailable right now');
 assert.equal(cards['Cloud'],'Too few cloudy nights to compare');
 assert.equal(cards['Rain'],'Could be chance');
 const card=title=>page.locator('.weather-card').filter({has:page.locator('h3',{hasText:new RegExp(`^${title}$`)})});
 const rain=await card('Rain').locator('.weather-bar-label').allInnerTexts();
 assert.deepEqual(rain.map(t=>t.split('\n')[0]),['Dry','Wet'],'dry nights against wet ones, two bars');
 const lit=await card('Wind').locator('.weather-bar-fill.is-highest').count();
 assert.equal(lit,1);
 assert.equal(await card('Wind').locator('.weather-bar-row').nth(2).locator('.is-highest').count(),1,'the tested end is marked, not the tallest bar');
 assert.match(await page.locator('.insights-class').innerText(),/12 visits\nMostly at Charca/);
 await page.locator('.insights-class').click();
 await page.locator('.insights-more').waitFor();
 assert.equal(await page.locator('.ov-panel img').count(),120);
 const more=await page.locator('.insights-more').boundingBox();assert.ok(more.height>=44,'Show older photos is glove-sized');
 await page.locator('.insights-more').click();
 await page.waitForFunction(()=>document.querySelectorAll('.ov-panel img').length===130);
 assert.equal(await page.locator('.insights-more').count(),0);
 await page.close();

 // ── Cameras: retire
 page=await newPage();
 await page.goto(base+'/cameras');
 // Retire is the last, red choice in the card's "…" menu, and asks first.
 await page.getByRole('button',{name:'More for Charca'}).click();
 const sw=page.locator('.menu button',{hasText:'Retire camera'});
 assert.ok((await sw.boundingBox()).height>=44);
 await sw.click();
 const ask=page.getByRole('alertdialog',{name:'Retire Charca?'});
 await ask.waitFor();assert.deepEqual(patches,[],'nothing is retired before the answer');
 await ask.getByRole('button',{name:'Retire camera'}).click();
 await page.locator('.cam-health',{hasText:'Retired'}).waitFor();
 assert.deepEqual(patches,[{retired:true}]);
 await page.getByRole('button',{name:'Bring back',exact:true}).waitFor();assert.equal(await page.locator('.cam-card').count(),0,'a removed camera is one line, with Bring back');
 await page.close();
 role='member';camera.retired_at=null;
 page=await newPage();
 await page.goto(base+'/cameras');
 await page.getByRole('button',{name:'More for Charca'}).click();
 await page.locator('.menu button').first().waitFor();
 assert.equal(await page.getByText('Retire camera').count(),0,'only an admin retires a camera');
 await page.close();

 assert.deepEqual(errors,[]);
 console.log('PASS: Tonight in visits with photos behind the fold, green band = best hours, watched nights and left-out note, no "1 nights", track record per verdict in times at a camera, a camera left out says so, this week against the weeks before it (each camera against its own usual), the weeks of a rare animal as plain visits; Insights finding only when tested and only of the two ends it tested (never the middle bar), dry against wet, too few cloudy nights, makeup in visits, class photos paged; retire from the card menu, asked first, for admins only.');
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exit(1)});
