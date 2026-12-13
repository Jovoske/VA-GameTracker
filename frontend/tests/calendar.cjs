// The Calendar against a fixture: pick an animal and its periods of the year are lanes
// under the months (a period over New Year is two bands), what is on today wears the
// accent and nothing else does, a tap on a period says what it is and what the cameras
// saw of it, the months under it are bars against "usual" with a month no camera sent
// photos left empty (not quiet), an animal the cameras never saw says so, "On now" lists
// the animals the cameras see, and a calendar that won't load says so with a way back.
// Run like map-and-stands.cjs (BASE_URL, PW_CHANNEL).
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const channel=process.env.PW_CHANNEL??'msedge',base=process.env.BASE_URL||'http://127.0.0.1:5173';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader']});
 const errors=[];
 try {
 const seen=(visits,nights,cameras,level,why=null)=>({visits,nights,cameras,level,why});
 const none=seen(0,0,0,null,'no_photos');
 const period=(kind,from,to,when,s,young)=>({kind,from,to,now:when.now??false,days_left:when.left??null,starts_in:when.starts??null,seen:s,...(young?{young}:{})});
 const months=rows=>rows.map(([visits,nights,cameras,level,why=null],i)=>({month:i+1,visits,nights,cameras,compared:level==null?0:cameras,level,why}));
 // 13 December. Boar: the rut and the acorns are on; March had no photos at all and
 // April too few nights to compare. November was the year's busiest month.
 const boar={id:'wild_boar',name:'Wild boar',visits:702,
  periods:[period('rut','11-01','01-15',{now:true,left:33},seen(380,290,4,1.41)),
   period('births','02-15','04-30',{starts:64},seen(140,300,4,0.62),{label:'Sow + piglets',visits:46,months:[4,5]}),
   period('mast','10-15','01-31',{now:true,left:49},seen(310,420,4,0.96))],
  months:months([[42,110,4,0.7],[33,100,4,0.55],[0,0,0,null,'no_photos'],[4,3,1,null,'few_nights'],[54,110,4,0.9],[60,110,4,1.0],
   [69,110,4,1.15],[66,110,4,1.1],[48,110,4,0.8],[72,110,4,1.2],[120,110,4,1.6],[84,45,4,1.3]])};
 const deer={id:'red_deer',name:'Red deer',visits:310,
  periods:[period('rut','09-10','10-15',{starts:271},seen(150,120,3,1.8)),
   period('births','05-10','06-20',{starts:148},seen(20,90,3,0.5),{label:'Hind + calf',visits:0,months:[]}),
   period('cast','03-01','04-30',{starts:78},none),period('velvet','04-01','07-31',{starts:109},seen(60,200,3,0.9)),
   period('mast','10-15','01-31',{now:true,left:49},seen(90,180,3,1.02))],
  months:months([[0,0,0,null,'no_photos'],[0,0,0,null,'no_photos'],[0,0,0,null,'no_photos'],[0,0,0,null,'no_photos'],[10,60,3,0.5],[10,60,3,0.5],
   [20,60,3,0.8],[30,60,3,0.9],[90,60,3,1.9],[80,60,3,1.5],[40,60,3,1.0],[30,36,3,1.0]])};
 // Three visits in the year, at the one camera that has ever had one: nothing to
 // compare with usual, so its months are the visits themselves.
 const ibex={id:'ibex',name:'Ibex',visits:3,
  periods:[period('rut','11-01','12-31',{now:true,left:18},seen(2,42,1,null,'few_visits')),period('births','05-01','06-15',{starts:139},seen(1,46,1,null,'few_visits'))],
  months:months([0,0,0,0,1,0,0,0,0,0,2,0].map((v,i)=>[v,i===11?12:30,1,null,'few_visits']))};
 // Never on the cameras: its year is still its year (the rut ends in two days).
 const mouflon={id:'mouflon',name:'Mouflon',visits:0,
  periods:[period('rut','10-15','12-15',{now:true,left:2},none),period('births','03-15','05-15',{starts:92},none)],
  months:months(Array.from({length:12},()=>[0,0,0,null,'no_photos']))};
 const year={today:'2026-12-13',nights:365,cameras:4,species:[boar,deer,ibex,mouflon]};
 let answer='ok';
 const newPage=async(width=390)=>{
  const page=await browser.newPage({viewport:{width,height:844},serviceWorkers:'block',hasTouch:true,timezoneId:'Europe/Madrid',locale:'en-GB'});
  await page.addInitScript(()=>localStorage.setItem('gs_token','calendar-fixture'));
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',async route=>{
   const p=new URL(route.request().url()).pathname,json=b=>route.fulfill({contentType:'application/json',body:JSON.stringify(b)});
   if(p==='/api/auth/me')return json({id:'u1',email:'owner@x.local',role:'admin'});
   if(p==='/api/calendar'){
    if(answer==='down')return route.fulfill({status:500,contentType:'application/json',body:'{"detail":"boom"}'});
    return json({...year,generated_at:new Date().toISOString()});
   }
   if(p==='/api/alerts'||p==='/api/cameras'||p==='/api/species')return json([]);
   if(p==='/api/sits/mine')return json({live:[],to_report:[]});
   return json({});
  });
  return page;
 };
 const near=(a,b,what)=>assert.ok(Math.abs(a-b)<0.6,`${what}: ${a}, not ${b}`);
 const bands=lane=>lane.locator('.cal-band').evaluateAll(bs=>bs.map(b=>({left:parseFloat(b.style.left),width:parseFloat(b.style.width),colour:getComputedStyle(b).backgroundColor})));
 const detail=page=>page.locator('.cal-detail').innerText();

 // ── From the More menu; the animal most on the cameras is the one open
 let page=await newPage();
 await page.goto(base+'/cameras');
 await page.getByRole('button',{name:'More'}).click();
 await page.locator('#more-menu').getByRole('link',{name:'Calendar'}).click();
 await page.waitForURL(/\/calendar$/);
 await page.locator('.cal').waitFor();
 assert.equal(await page.locator('h1').innerText(),'Calendar');
 const chips=page.getByRole('radiogroup',{name:'Animal'}).getByRole('radio');
 assert.deepEqual(await chips.allInnerTexts(),['Wild boar','Red deer','Ibex','Mouflon']);
 assert.deepEqual(await chips.evaluateAll(cs=>cs.map(c=>c.getAttribute('aria-checked'))),['true','false','false','false']);

 // ── The lanes: a name, "Now" where it is on, its dates, and a band under the months
 const lanes=page.locator('.cal-lane');
 assert.deepEqual((await lanes.allInnerTexts()).map(x=>x.replace(/\s+/g,' ').trim()),
  ['Rut Now 1 Nov to 15 Jan','Births 15 Feb to 30 Apr','Acorn drop Now 15 Oct to 31 Jan']);
 // The rut runs over New Year: January's half at the left edge, November's at the right.
 const rut=await bands(lanes.nth(0));
 assert.equal(rut.length,2);
 near(rut[0].left,0,'rut, January');near(rut[0].width,15/31/12*100,'rut ends 15 January');
 near(rut[1].left,10/12*100,'rut starts 1 November');near(rut[1].left+rut[1].width,100,'rut runs to the end of the year');
 const births=await bands(lanes.nth(1));
 assert.equal(births.length,1);
 near(births[0].left,(1+14/28)/12*100,'births start 15 February');near(births[0].left+births[0].width,4/12*100,'births end 30 April');
 // The accent is "now": the rut and the acorns, never the births.
 const mast=await bands(lanes.nth(2));
 assert.equal(rut[1].colour,mast[1].colour);assert.notEqual(births[0].colour,rut[1].colour,'a period that is not on is not in the accent');
 const today=await page.locator('.cal-today').evaluateAll(ts=>ts.map(x=>parseFloat(x.style.left)));
 assert.equal(today.length,3);near(today[0],(11+12.5/31)/12*100,'today is 13 December');
 assert.deepEqual(await page.locator('.cal-axis').first().locator('span').allInnerTexts(),['J','F','M','A','M','J','J','A','S','O','N','D']);

 // ── Read first: what is on now, with what the cameras saw of it
 assert.deepEqual(await lanes.evaluateAll(ls=>ls.map(l=>l.getAttribute('aria-pressed'))),['true','false','false']);
 assert.match(await detail(page),/^Rut\s*1 Nov to 15 Jan\s*On now, 33 days left\s*Males roam, fight and move in daylight[^\n]*\s*On your cameras: 41% more visits in this period than on the same cameras’ other nights\. 380 visits on 290 counted nights\.$/);
 await lanes.nth(1).click();
 assert.match(await detail(page),/^Births\s*15 Feb to 30 Apr\s*Starts in 9 weeks\s*Females keep apart[^\n]*\s*On your cameras: 38% fewer visits in this period than on the same cameras’ other nights\. 140 visits on 300 counted nights\.\s*Sow \+ piglets: on the cameras in April and May \(46 visits\)\.$/);
 await lanes.nth(2).click();
 assert.match(await detail(page),/^Acorn drop\s*15 Oct to 31 Jan\s*On now, 49 days left\s*Acorns are on the ground[^\n]*\s*On your cameras: about as many visits in this period as on the same cameras’ other nights\. 310 visits on 420 counted nights\.$/);

 // ── The months on the cameras: a bar against "usual", this month the only accent
 const strip=page.locator('.cal-strip');
 const cols=await strip.locator('.cal-month').evaluateAll(cs=>cs.map(c=>{const b=c.querySelector('.cal-bar');return {label:c.getAttribute('aria-label'),bar:b?getComputedStyle(b).backgroundColor:null,h:b?b.offsetHeight:0,dash:!!c.querySelector('.cal-dash')}}));
 assert.equal(cols.length,12);
 assert.equal(cols[2].label,'March: No camera sent photos these nights');assert.equal(cols[2].bar,null,'a month with no photos has no bar');assert.equal(cols[2].dash,false);
 assert.equal(cols[3].label,'April: Too few nights with photos to compare');assert.equal(cols[3].bar,null);assert.equal(cols[3].dash,true,'counted, but too little to compare');
 assert.equal(cols[10].label,'November: 60% more visits than usual');assert.equal(cols[5].label,'June: About as many visits as usual');assert.equal(cols[1].label,'February: 45% fewer visits than usual');
 assert.equal(cols.filter(c=>c.bar===cols[11].bar).length,1,'only this month wears the accent');
 assert.ok(cols[10].h>cols[11].h&&cols[11].h>cols[5].h&&cols[5].h>cols[1].h,'a bar is as tall as its month against usual');
 const usual=await strip.evaluate(s=>{const l=s.querySelector('.cal-usual').getBoundingClientRect(),r=s.getBoundingClientRect();return (r.bottom-l.bottom)/r.height});
 assert.ok(Math.abs(usual-1/1.6)<0.04,`the dashed line sits at usual, not ${usual}`);
 await strip.locator('.cal-month').nth(10).click();
 assert.match(await detail(page),/^November\s*60% more visits than usual\s*120 visits · 110 nights counted across 4 cameras$/);
 assert.deepEqual(await lanes.evaluateAll(ls=>ls.map(l=>l.getAttribute('aria-pressed'))),['false','false','false'],'a month or a period, one at a time');
 await strip.locator('.cal-month').nth(2).click();
 assert.match(await detail(page),/^March\s*No camera sent photos these nights$/);
 // The same as a table: only the months a camera counted in.
 await page.getByText('Month by month').click();
 const rows=await page.locator('.aw-table tbody tr').evaluateAll(rs=>rs.map(r=>[...r.children].map(c=>c.textContent).join('|')));
 assert.equal(rows.length,11);assert.equal(rows[0],'January|42|4|110|-30%');assert.equal(rows[2],'April|4|1|3|–');assert.equal(rows[10],'December|84|4|45|+30%');
 const card=await page.locator('.cal').innerText();
 assert.match(card,/Usual dates for Spain\. They shift a few weeks with the region, the altitude and the year\.\s*Only the cameras that have seen this animal are counted, each against its own other months\. Nights a camera sent no photos are left out, not counted as quiet\./);

 // ── On now: the animals the cameras see, each with what is on; a tap opens its year
 const now=page.locator('#cal-now-h').locator('..');
 assert.deepEqual((await now.locator('.cal-now-row').allInnerTexts()).map(x=>x.replace(/\s+/g,' ').trim()),
  ['Wild boar Rut until 15 Jan · Acorn drop until 31 Jan','Red deer Acorn drop until 31 Jan','Ibex Rut until 31 Dec'],'Mouflon is not on the cameras, so not in the list');
 await now.locator('.cal-now-row').nth(1).click();
 await page.waitForURL(/\/calendar\?animal=red_deer$/);
 assert.deepEqual(await chips.evaluateAll(cs=>cs.map(c=>c.getAttribute('aria-checked'))),['false','true','false','false']);
 // (September is "Sep" or "Sept", as the browser's English has it.)
 assert.deepEqual((await lanes.allInnerTexts()).map(x=>x.replace(/\s+/g,' ').trim().replace('Sept','Sep')),
  ['Rut 10 Sep to 15 Oct','Births 10 May to 20 Jun','Antlers cast 1 Mar to 30 Apr','Antlers in velvet 1 Apr to 31 Jul','Acorn drop Now 15 Oct to 31 Jan']);
 assert.match(await detail(page),/^Acorn drop/,'what is on now is read first');
 await lanes.nth(0).click();
 assert.match(await detail(page),/^Rut\s*10 Sept? to 15 Oct\s*Starts in 39 weeks\s*[^\n]*\s*On your cameras: 80% more visits in this period[^\n]*150 visits on 120 counted nights\.$/);
 await lanes.nth(1).click();
 assert.match(await detail(page),/Hind \+ calf: no photos on the cameras in the last 12 months\.$/);
 await lanes.nth(2).click();
 assert.match(await detail(page),/^Antlers cast\s*1 Mar to 30 Apr\s*Starts in 11 weeks\s*[^\n]*\s*On your cameras: no photos from this period in the last 12 months\.$/);

 // ── A rare animal: too little to compare with usual, so the bars are its visits
 await chips.nth(2).click();
 await page.waitForURL(/animal=ibex$/);
 const rare=await page.locator('.cal').innerText();
 assert.match(rare,/On your cameras\s*Visits each month, last 12 months\. Too few to compare with usual\./);
 assert.match(rare,/Only the cameras that have seen this animal are counted\. Nights a camera sent no photos are left out, not counted as quiet\./);
 assert.equal(await page.locator('.cal-usual').count(),0,'no "usual" line to read them against');
 const ib=await page.locator('.cal-month').evaluateAll(cs=>cs.map(c=>{const b=c.querySelector('.cal-bar');return {label:c.getAttribute('aria-label'),h:b?b.offsetHeight:null,dash:!!c.querySelector('.cal-dash')}}));
 assert.equal(ib[4].label,'May: 1 visit');assert.equal(ib[10].label,'November: 2 visits');assert.equal(ib[0].label,'January: No visits');
 assert.ok(ib.every(c=>c.h!=null&&!c.dash),'every counted month has a bar, a month with none a tick');
 assert.ok(ib[10].h>ib[4].h&&ib[4].h>ib[0].h&&ib[0].h<=2,'a bar is as tall as its visits');
 assert.match(await detail(page),/^Rut\s*1 Nov to 31 Dec\s*On now, 18 days left\s*[^\n]*\s*On your cameras: too few visits to compare\. 2 visits on 42 counted nights\.$/);
 await page.locator('.cal-month').nth(10).click();
 assert.match(await detail(page),/^November\s*2 visits · 30 nights counted across 1 camera$/);
 await page.getByText('Month by month').click();
 assert.deepEqual(await page.locator('.aw-table thead th').allInnerTexts(),['Month','Visits','Cameras','Nights counted']);
 assert.equal(await page.locator('.aw-table tbody tr').nth(10).evaluate(r=>[...r.children].map(c=>c.textContent).join('|')),'November|2|1|30');

 // ── An animal the cameras never saw: its year, and no chart of nothing
 await chips.nth(3).click();
 await page.waitForURL(/animal=mouflon$/);
 const mou=await page.locator('.cal').innerText();
 assert.match(mou,/On your cameras\s*Mouflon has not been on the cameras in the last 12 months\./);
 assert.match(await detail(page),/^Rut\s*15 Oct to 15 Dec\s*On now, 2 days left/);
 assert.doesNotMatch(await detail(page),/On your cameras/,'said once, above');
 assert.equal(await page.locator('.cal-strip').count(),0);assert.equal(await page.locator('.aw-fold').count(),0);
 assert.doesNotMatch(mou,/Only the cameras that have seen/);
 await page.close();

 // ── A link to one animal opens it; at 320 px nothing runs off the phone
 page=await newPage(320);
 await page.goto(base+'/calendar?animal=red_deer');
 await page.locator('.cal').waitFor();
 assert.equal(await page.getByRole('radio',{checked:true}).innerText(),'Red deer');
 await page.getByText('Month by month').click();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),0,'the calendar fits a small phone');
 const cut=()=>page.locator('.cal-lane .cal-kind, .cal-lane .cal-dates').evaluateAll(els=>els.filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.textContent));
 assert.deepEqual(await cut(),[],'no period name or date cut short');
 // A lane is as wide as the card whatever its heading needs. Text set wider (a browser
 // that writes the dates out longer, a phone's fallback font): the dates drop under
 // the name; the lane does not grow past the card and push the page wide.
 const lanesFit=()=>page.evaluate(()=>{const card=document.querySelector('.cal').getBoundingClientRect();return [...document.querySelectorAll('.cal-lane, .cal-detail > *')].filter(l=>l.getBoundingClientRect().right>card.right+0.5||l.scrollWidth>l.clientWidth+1).map(l=>l.textContent)});
 assert.deepEqual(await lanesFit(),[]);
 for(const animal of ['wild_boar','red_deer']){
  await page.goto(base+'/calendar?animal='+animal);
  await page.locator('.cal').waitFor();
  await page.addStyleTag({content:'.calendar-page, .calendar-page * { letter-spacing: 4px !important }'});
  for(let i=0;i<await page.locator('.cal-lane').count();i++){
   await page.locator('.cal-lane').nth(i).click();
   assert.deepEqual(await lanesFit(),[],`${animal}: a lane or its detail wider than the card`);
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),0,`${animal}: wider text does not widen the page`);
  assert.deepEqual(await cut(),[],`${animal}: nothing cut short`);
 }
 const heads=await page.locator('.cal-lane-head').evaluateAll(hs=>hs.map(h=>h.getBoundingClientRect().height));
 assert.ok(heads.some(h=>h>30),'with no room beside the name, the dates take a line of their own');
 await page.close();

 // ── A calendar that won't load says so, with a way back
 answer='down';
 page=await newPage();
 await page.goto(base+'/calendar');
 const alert=page.getByRole('alert');
 await alert.waitFor();
 assert.match(await alert.innerText(),/Could not load the calendar\./);
 assert.equal(await page.locator('.cal').count(),0);
 answer='ok';
 await alert.getByRole('button',{name:'Try again'}).click();
 await page.locator('.cal').waitFor();
 assert.equal(await page.getByRole('alert').count(),0);
 await page.close();

 assert.deepEqual(errors,[]);
 console.log('PASS: Calendar under More; an animal\'s periods as lanes under the months (over New Year in two bands), the accent only on what is on now and on this month, a period says what it is and what the cameras saw of it, the months against usual with no-photo months left empty, the young named under births, the months of a rare animal are its visits, an animal never seen says so, On now lists the animals on the cameras, 320 px fits, a failed load says so and recovers.');
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exit(1)});
