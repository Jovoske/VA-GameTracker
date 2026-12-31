// Feature 24 and audit B-06: the map works with no signal.
// Runs the BUILT app (npm run build first) with its real service worker, from a small
// server in this file that serves dist/ the way Db01 does and passes /api to a live
// backend (API_URL, e.g. a devstack), or drops the connection (no signal). The base
// map's pictures are stubbed (IGN is not reachable from here) with a 256 px PNG.
// Proves: "Download the estate for offline" saves only the estate's box at zooms
// 11 to 18 and says so ("Estate map saved on this phone · N MB · just now"); Esri's
// world imagery can't be saved; with no signal at all the map reopens with its
// pictures, every placed stand and camera, a camera's sheet with its photos, and an
// honest line about how old it is; a copy from an earlier night drops its wind; an
// admin sets the estate's box and a member can't; Remove takes it off the phone.
// And (review R4FE-2 to 5): the download carries on with the Map sheet closed, says
// how far it has got on the map, and a Stop leaves "Part of the estate saved" that can
// be finished or removed; zoomed in past what was saved the map says "This close needs
// signal"; on a link that never answers the camera sheet paints the photos saved on
// the phone; pictures that never come settle on one notice instead of swapping bases
// for ever, and with no signal the map never turns to Esri's.
// Env: API_URL (required), EMAIL / MEMBER_EMAIL / PASSWORD (devstack logins),
// PLAYWRIGHT_MODULE, PW_CHANNEL (as the other tests), DIST (default ../dist),
// UX_SCREENSHOTS (a folder for screenshots).
// The worker's own requests are routed like the page's only with this set
// (Chromium, Playwright 1.4x-1.5x). A route on the page's requests goes round the
// worker, so the stubbed pictures are routed only while there is signal: with none,
// the worker alone answers, as on a phone in the valley.
// Going offline doesn't stop the worker's own requests: a picture it hasn't saved
// still went out to the network, and where the real IGN answers (CI) the map had it.
// So the picture servers don't resolve in this browser at all; with signal the route
// answers their pictures before any lookup.
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS='1';
const NO_PICTURE_SERVERS='--host-resolver-rules='+['www.ign.es','wmts-mapa-lidar.idee.es','server.arcgisonline.com','ovc.catastro.meh.es'].map(h=>`MAP ${h} ~NOTFOUND`).join(', ');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),path=require('node:path'),zlib=require('node:zlib');
const dist=process.env.DIST||path.join(__dirname,'..','dist');
const API=process.env.API_URL;
const shots=process.env.UX_SCREENSHOTS;

// A 256x256 PNG of one colour, so a screenshot shows where the map has pictures.
function png(r,g,b){
 const crcTable=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0});
 const crc=buf=>{let c=0xffffffff;for(const x of buf)c=crcTable[(c^x)&0xff]^(c>>>8);return (c^0xffffffff)>>>0};
 const chunk=(type,data)=>{const len=Buffer.alloc(4);len.writeUInt32BE(data.length);const td=Buffer.concat([Buffer.from(type),data]);const c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([len,td,c])};
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(256,0);ihdr.writeUInt32BE(256,4);ihdr[8]=8;ihdr[9]=2;
 const row=Buffer.concat([Buffer.from([0]),Buffer.alloc(256*3).map((_,i)=>[r,g,b][i%3])]);
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(Buffer.concat(Array(256).fill(row)))),chunk('IEND',Buffer.alloc(0))]);
}
const TILE=png(40,170,80);

// Which ground an IGN WMTS tile covers.
const tileOf=u=>{const q=new URL(u).searchParams;return {z:+q.get('tilematrix'),x:+q.get('tilecol'),y:+q.get('tilerow'),layer:q.get('layer')}};
const lonOf=(x,z)=>x/2**z*360-180;
const latOf=(y,z)=>{const n=Math.PI-2*Math.PI*y/2**z;return 180/Math.PI*Math.atan(Math.sinh(n))};
const touches=(t,b)=>lonOf(t.x,t.z)<=b.east&&lonOf(t.x+1,t.z)>=b.west&&latOf(t.y,t.z)>=b.south&&latOf(t.y+1,t.z)<=b.north;

const net={mode:'pass'};
// The LiDAR map as our server has drawn it: not at all until section 6, whatever the backend
// under this test has; and what was asked of it.
const lidar={relief:null,asked:[],ground:[]};
// The land's heights, for 3D: a plain 100 m up, a height written as a colour.
const PLAIN=png(128,100,0);
// Requests held open on a link that never answers (net.mode 'hang').
const held=[];
const types={'.js':'text/javascript','.css':'text/css','.html':'text/html','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.woff2':'font/woff2','.svg':'image/svg+xml'};
const server=http.createServer((req,res)=>{
 const u=new URL(req.url,'http://x');
 if(net.mode==='drop')return req.socket.destroy();
 if(u.pathname.startsWith('/api/')){
  if(net.mode==='hang'){held.push(res);return}
  if(lidar.relief&&u.pathname.startsWith('/api/map/relief/')){
   const [z,x,y]=u.pathname.split('/').slice(-3).map(Number),shape=u.pathname.includes('/ground/');(shape?lidar.ground:lidar.asked).push({z,x,y,v:u.searchParams.get('v'),auth:req.headers.authorization});
   if(!req.headers.authorization||u.searchParams.get('v')!==lidar.relief.version){res.writeHead(404);return res.end()}
   res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'private, max-age=31536000, immutable'});return res.end(shape?PLAIN:TILE);
  }
  if(u.pathname==='/api/map/tonight'){
   return fetch(API+u.pathname,{headers:{Authorization:req.headers.authorization}}).then(async r=>{const d=await r.json();res.writeHead(r.status,{'Content-Type':'application/json'});res.end(JSON.stringify(r.ok?{...d,relief:lidar.relief}:d))}).catch(()=>{res.writeHead(502);res.end()});
  }
  const up=http.request(API+u.pathname+u.search,{method:req.method,headers:{...req.headers,host:new URL(API).host}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res)});
  up.on('error',()=>{res.writeHead(502);res.end()});
  return req.pipe(up);
 }
 let file=path.join(dist,path.normalize(u.pathname).replace(/^(\.\.[/\\])+/,''));
 if(!fs.existsSync(file)||fs.statSync(file).isDirectory())file=path.join(dist,'index.html');
 res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':file.includes(`${path.sep}assets${path.sep}`)?'public, max-age=31536000, immutable':'no-cache'});
 res.end(fs.readFileSync(file));
});
const login=async(email)=>(await (await fetch(API+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password:process.env.PASSWORD||'changeme'})})).json()).access_token;
const call=async(tok,p,o={})=>{const r=await fetch(API+'/api'+p,{...o,headers:{'Content-Type':'application/json',Authorization:'Bearer '+tok}});return {status:r.status,body:await r.json().catch(()=>null)}};

(async()=>{
 assert.ok(API,'set API_URL to a running backend (a devstack)');
 assert.ok(fs.existsSync(path.join(dist,'sw.js'))&&!fs.readFileSync(path.join(dist,'sw.js'),'utf8').includes('__GS_BUILD__'),'run npm run build first: dist/sw.js must be stamped');
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${server.address().port}`;
 const channel=process.env.PW_CHANNEL??'msedge';
 const browser=await chromium.launch({headless:true,...(channel?{channel}:{}),args:['--enable-unsafe-swiftshader','--use-gl=swiftshader',NO_PICTURE_SERVERS]});
 const admin=await login(process.env.EMAIL||'admin@gamesense.local');
 const member=await login(process.env.MEMBER_EMAIL||'member@gamesense.local');
 await call(admin,'/estate/box',{method:'DELETE'});
 const estate=(await call(admin,'/estate')).body;
 const placed=(await call(admin,'/map/tonight')).body.stands.filter(s=>s.lat!=null).length+(await call(admin,'/map/cameras')).body.filter(c=>c.lat!=null).length;
 const errors=[];
 const tiles=[];
 // slow.ms: each picture takes this long, so a download can be caught part way.
 const slow={ms:0};
 const stubTiles=ctx=>ctx.route(/ign\.es|idee\.es|arcgisonline|catastro/,async r=>{tiles.push(r.request().url());if(slow.ms)await new Promise(res=>setTimeout(res,slow.ms));return r.fulfill({status:200,contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:TILE}).catch(()=>{})});
 // No signal: the backend and the tile servers unreachable, for the page and its worker.
 const signal=async(ctx,on)=>{net.mode=on?'pass':'drop';if(on){await ctx.setOffline(false);await stubTiles(ctx)}else{await ctx.unrouteAll({behavior:'ignoreErrors'});await ctx.setOffline(true)}};
 const context=async(tok)=>{
  const ctx=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'allow',hasTouch:true,isMobile:true,timezoneId:'Europe/Madrid',locale:'en-GB'});
  await ctx.addInitScript(t=>{if(!localStorage.getItem('gs_token'))localStorage.setItem('gs_token',t)},tok);
  await stubTiles(ctx);
  return ctx;
 };
 const open=async(ctx)=>{const page=await ctx.newPage();page.on('pageerror',e=>errors.push(e.message));return page};
 const sheet=async page=>{await page.getByRole('button',{name:'Map type, layers and tools'}).click();await page.locator('.msheet-offline').waitFor()};
 const status=async page=>{await page.waitForFunction(()=>!/^Checking this phone/.test(document.querySelector('.msheet-offline .msheet-status')?.textContent||'Checking this phone'));return page.locator('.msheet-offline .msheet-status').innerText()};
 const notices=page=>page.locator('.map-notices').innerText().catch(()=>'');
 // What a camera sheet shows and how its photo requests went (none listed: still waiting), for a failure's log.
 const sheetState=page=>page.evaluate(()=>({age:document.querySelector('.cam-strip-age')?.textContent??null,sheet:(document.querySelector('.bsheet')?.innerText||'').slice(0,400),worker:!!navigator.serviceWorker.controller,photos:performance.getEntriesByType('resource').filter(r=>r.name.includes('/api/photos')).map(r=>({url:r.name.replace(location.origin,''),ms:Math.round(r.duration),status:r.responseStatus}))})).catch(e=>e.message);
 // Watch the map's notices for a while: each different text, in order.
 const watch=async(page,ms)=>{const seen=[];for(const end=Date.now()+ms;Date.now()<end;){const t=await notices(page);if(seen[seen.length-1]!==t)seen.push(t);await page.waitForTimeout(250)}return seen};
 const ready=async page=>{await page.evaluate(()=>navigator.serviceWorker.ready);await page.waitForFunction(async()=>{const k=(await caches.keys()).find(n=>n.startsWith('gamesense-shell-'));if(!k||!navigator.serviceWorker.controller)return false;return (await (await caches.open(k)).keys()).some(r=>/\/assets\/Map-.*\.js$/.test(r.url))},null,{timeout:30000,polling:500})};
 // Share of the map painted by the stubbed picture (green), not the dark page, with
 // the pins, buttons and lines over it hidden for the measure, and the moving wind: how
 // much of the map its streaks cover is the day's weather.
 const painted=async page=>{
  const hide=await page.addStyleTag({content:'.map-top,.map-top *,.map-pin,.zone-tag,.map-fabs,.map-scale,.wind-time,.map-wind,.maplibregl-ctrl{visibility:hidden!important;transition:none!important}'});
  const shot=(await page.locator('.map-canvas').screenshot()).toString('base64');
  await hide.evaluate(e=>e.remove());
  return page.evaluate(async b64=>{const img=new Image();img.src='data:image/png;base64,'+b64;await img.decode();const c=document.createElement('canvas');c.width=img.width;c.height=img.height;const g=c.getContext('2d');g.drawImage(img,0,0);
   const d=g.getImageData(0,0,c.width,c.height).data;let green=0,n=0;for(let i=0;i<d.length;i+=16){n++;if(d[i+1]>d[i]+30&&d[i+1]>d[i+2]+30)green++}return green/n},shot);
 };
 try {
 // ── 1. With signal: the whole app stored by its worker; the estate saved on demand ──
 const ctx=await context(admin),page=await open(ctx);
 await page.goto(base+'/map');
 await ready(page);
 await page.reload();await page.locator('.map-pin').first().waitFor({timeout:20000});
 assert.equal(await page.locator('.map-pin').count(),placed,'every placed stand and camera');
 await sheet(page);
 await page.locator('.msheet-offline').scrollIntoViewIfNeeded();
 assert.match(await status(page),/^Not saved on this phone\./);
 assert.deepEqual(await page.locator('.msheet-offline [role=radio]').allInnerTexts(),['Aerial','Topo'],'Esri’s world imagery is never offered for saving');
 assert.match(await page.locator('.msheet-offline .msheet-box').innerText(),/drawn round the stands, cameras and bedding/,'an admin sees the box and where it comes from');
 assert.equal(await page.locator('.msheet-offline details summary').count(),1);
 assert.match(await page.locator('.msheet-offline details summary').innerText(),/^About \d+ MB\. Best on Wi-Fi\.$/);
 if(shots){fs.mkdirSync(shots,{recursive:true});await page.screenshot({path:shots+'/offline-sheet.png'})}
 tiles.length=0;
 const main=page.getByRole('button',{name:'Download the estate for offline'});
 assert.ok((await main.boundingBox()).height>=56,'the main action is glove-sized');
 // Slow pictures, so the download can be caught part way.
 slow.ms=120;
 await main.click();
 await page.waitForFunction(()=>/Saving the map… (\d+)/.test(document.querySelector('.msheet-progress')?.textContent||'')&&+RegExp.$1>=40,null,{timeout:60000,polling:100});
 // It carries on with the Map sheet closed, and the map says how far it has got.
 await page.keyboard.press('Escape');
 await page.locator('.msheet-offline').waitFor({state:'detached'});
 const pill=page.locator('.map-pill--saving');
 await pill.waitFor();
 const doneNow=async()=>+/Saving the map… ([\d,]+)/.exec(await pill.innerText())[1].replace(/,/g,'');
 const n1=await doneNow();await page.waitForTimeout(2000);const n2=await doneNow();
 assert.ok(n2>n1,`the download carries on with the sheet closed (${n1} then ${n2})`);
 if(shots)await page.screenshot({path:shots+'/offline-progress-on-map.png'});
 // Stop, on the map: what came through is kept, said as such, and can be removed.
 await pill.getByRole('button',{name:'Stop saving the map'}).click();
 await pill.waitFor({state:'detached',timeout:20000});
 await page.waitForFunction(()=>/Stopped\. What came through is kept/.test(document.querySelector('.map-notices')?.textContent||''),null,{timeout:5000});
 slow.ms=0;
 await sheet(page);
 assert.match(await status(page),/^Part of the estate saved on this phone · \d+ (MB|KB) · just now$/);
 assert.match(await page.locator('.msheet-offline').innerText(),/[\d,]+ of [\d,]+ map squares so far\. Download again to finish it\./);
 assert.equal(await page.getByRole('button',{name:'Remove from this phone'}).count(),1,'what a stopped download left can be removed');
 await page.reload();await page.locator('.map-pin').first().waitFor({timeout:20000});
 await sheet(page);
 assert.match(await status(page),/^Part of the estate saved on this phone/,'after a reload too');
 assert.equal(await page.getByRole('button',{name:'Remove from this phone'}).count(),1);
 if(shots)await page.screenshot({path:shots+'/offline-part-saved.png'});
 await page.getByRole('button',{name:'Finish the download'}).click();
 await page.waitForFunction(()=>/^Estate map saved on this phone · \d+ (MB|KB) · just now$/.test(document.querySelector('.msheet-offline .msheet-status')?.textContent||''),null,{timeout:120000,polling:250});
 assert.match(await page.locator('.msheet-offline').innerText(),/Saved\. The map works here with no signal\./);
 const saved=tiles.map(tileOf).filter(t=>t.layer==='OI.OrthoimageCoverage');
 assert.ok(saved.length>50,`the estate’s pictures were fetched (${saved.length})`);
 assert.ok(saved.every(t=>t.z>=11&&t.z<=18),'only the zooms a hunter uses, 11 to 18');
 assert.ok(saved.every(t=>touches(t,estate.box)),'nothing outside the estate’s box');
 const kept=await page.evaluate(async()=>{const c=await caches.open('gamesense-estate-v1');const k=(await c.keys()).map(r=>r.url);return {tiles:k.filter(u=>u.includes('ign.es')).length,thumbs:k.filter(u=>/\/thumb$/.test(u)).length,api:k.filter(u=>/\/api\/(photos|map\/paths|estate)/.test(u)).length}});
 assert.equal(kept.tiles,new Set(saved.map(t=>`${t.z}/${t.x}/${t.y}`)).size,'each picture kept once');
 assert.ok(kept.thumbs>0&&kept.api>=3,`the camera sheets and their photos too (${JSON.stringify(kept)})`);
 if(shots)await page.screenshot({path:shots+'/offline-saved.png'});
 // A second download fetches nothing it already has.
 tiles.length=0;await page.getByRole('button',{name:'Download again'}).click();
 await page.waitForFunction(()=>/Saved\./.test(document.querySelector('.msheet-offline')?.textContent||'')&&!document.querySelector('.msheet-progress'),null,{timeout:60000,polling:250});
 assert.ok(tiles.filter(u=>u.includes('ign.es')).length<saved.length/2,`a second download asks again only for what it lacks (${tiles.length})`);

 // ── 2. No signal at all: the map opens with its pictures, pins and camera sheets ──
 await signal(ctx,false);
 await page.goto(base+'/map').catch(()=>{});
 await page.locator('.map-pin').first().waitFor({timeout:20000});
 await page.waitForTimeout(2500);
 assert.equal(await page.locator('.map-pin').count(),placed,'with no signal: every placed stand and camera');
 await page.waitForFunction(()=>/^No signal\. Map from (just now|\d+ min ago)\./.test(document.querySelector('.map-pill--age')?.textContent||''),null,{timeout:20000});
 const green=await painted(page);
 assert.ok(green>.95,`with no signal the estate’s pictures show (${Math.round(green*100)}% of the map)`);
 assert.doesNotMatch(await notices(page),/didn’t load|needs signal|isn’t saved/,'the saved estate covers the view');
 if(shots)await page.screenshot({path:shots+'/offline-map.png'});
 // A camera's sheet: its latest photos from the phone.
 await page.locator('.map-pin--camera').first().click({force:true});
 // At estate zoom a camera's pin sits on its stand's: "Which one?" asks.
 await page.waitForTimeout(400);const pickRow=page.locator('.map-pick-row',{hasText:'Camera'}).first();if(await pickRow.count())await pickRow.click();
 await page.locator('.cam-strip-row img').first().waitFor({timeout:15000});
 await page.waitForFunction(()=>[...document.querySelectorAll('.cam-strip-row img')].slice(0,3).every(i=>i.complete&&i.naturalWidth>0),null,{timeout:15000});
 await page.waitForFunction(()=>/^No signal\. These photos were saved on this phone (just now|\d+ min ago)\.$/.test(document.querySelector('.cam-strip-age')?.textContent||''),null,{timeout:15000}).catch(async e=>{console.log('The camera sheet:',JSON.stringify(await sheetState(page)),'page errors:',JSON.stringify(errors));throw e});
 assert.equal(await page.locator('.bsheet .map-inline-error').count(),0,'no "No signal, so the photos didn’t load"');
 if(shots)await page.screenshot({path:shots+'/offline-camera.png'});
 await page.keyboard.press('Escape');
 // Zoomed in past the closest level saved: that needs signal, and it says so (R4FE-5).
 await page.locator('.bsheet').waitFor({state:'detached'});
 for(let i=0;i<6;i++){await page.getByRole('button',{name:'Zoom in'}).click();await page.waitForTimeout(400)}
 await page.waitForFunction(()=>/This close needs signal\. Zoom out a little for the map saved on this phone\./.test(document.querySelector('.map-notices')?.textContent||''),null,{timeout:15000}).catch(async e=>{console.log('Zoomed in:',JSON.stringify({scale:await page.locator('.map-scale').innerText().catch(()=>null),notices:await notices(page),online:await page.evaluate(()=>navigator.onLine)}),'page errors:',JSON.stringify(errors));throw e});
 assert.doesNotMatch(await notices(page),/past the estate/,'the view is on the estate');
 if(shots)await page.screenshot({path:shots+'/offline-too-close.png'});
 // The Map sheet says what the phone has.
 await page.goto(base+'/map').catch(()=>{});await page.locator('.map-pin').first().waitFor({timeout:20000});
 await sheet(page);
 assert.match(await status(page),/^Estate map saved on this phone · \d+ (MB|KB) · just now$/);

 // ── 3. A saved copy from an earlier night keeps its ground and drops its wind ──
 const later=await open(ctx);await later.clock.install({time:new Date(Date.now()+30*3600e3)});
 await later.goto(base+'/map').catch(()=>{});await later.locator('.map-pin').first().waitFor({timeout:20000});
 await later.waitForFunction(()=>/Its wind was for that night, so it isn’t shown\./.test(document.querySelector('.map-pill--age')?.textContent||''),null,{timeout:20000});
 assert.doesNotMatch(await later.locator('.map-windbar').innerText(),/From the /,'no wind direction from an earlier night');
 await later.locator('.map-pin--stand').first().click({force:true});
 await later.waitForTimeout(400);const pick2=later.locator('.map-pick-row',{hasText:'Stand'}).first();if(await pick2.count())await pick2.click();
 await later.locator('.bsheet-verdict').waitFor();
 assert.doesNotMatch(await later.locator('.bsheet').innerText(),/Wind is (right|wrong)/,'no verdict from last night’s wind');
 assert.match(await later.locator('.bsheet').innerText(),/earlier night/);
 await later.close();

 // ── 3b. One bar that never answers: the camera sheet paints what the phone saved ──
 await signal(ctx,true);net.mode='hang';
 {
  const cam=(await call(admin,'/map/cameras')).body.find(c=>c.lat!=null);
  const hang=await open(ctx);
  await hang.goto(base+'/map?camera='+cam.id).catch(()=>{});
  // Long before the sheet's own 20 s wait for an answer runs out.
  await hang.locator('.cam-strip-row img').first().waitFor({timeout:8000});
  // (Any age: the earlier-night page above moved this context's clock on.)
  await hang.waitForFunction(()=>/^No answer from the server\. These photos were saved on this phone (just now|.+ ago)\.$/.test(document.querySelector('.cam-strip-age')?.textContent||''),null,{timeout:30000});
  assert.ok(await hang.locator('.cam-strip-row img').count()>0,'the saved photos stay when the answer never comes');
  assert.equal(await hang.locator('.bsheet .map-inline-error').count(),0);
  if(shots)await hang.screenshot({path:shots+'/offline-hanging-link.png'});
  await hang.close();
 }
 held.splice(0).forEach(r=>{try{r.destroy()}catch{}});

 // ── 4. Back with signal: an admin sets the box, a member downloads what it covers ──
 await signal(ctx,true);
 await page.goto(base+'/map');await page.locator('.map-pin').first().waitFor({timeout:20000});
 await page.waitForFunction(()=>!document.querySelector('.map-pill--age'),null,{timeout:20000});
 await sheet(page);
 await page.getByRole('button',{name:'Use this view as the estate'}).click();
 await page.waitForFunction(()=>/set by an admin/.test(document.querySelector('.msheet-box')?.textContent||''),null,{timeout:15000});
 assert.match(await page.locator('.msheet-offline').innerText(),/The estate’s box has changed since\. Download again to match it\./);
 const set=(await call(member,'/estate')).body;
 assert.equal(set.box_set,true);
 assert.ok(set.box.north-set.box.south<estate.box.north-estate.box.south+1,'the view above the sheet, not the whole screen');
 assert.equal((await call(member,'/estate/box',{method:'PUT',body:JSON.stringify(estate.box)})).status,403,'members can’t set it');
 // Remove.
 await page.getByRole('button',{name:'Remove from this phone'}).click();
 await page.locator('.msheet-offline .map-confirm').getByRole('button',{name:'Remove'}).click();
 await page.waitForFunction(()=>/^Not saved on this phone\./.test(document.querySelector('.msheet-offline .msheet-status')?.textContent||''));
 assert.ok(!(await page.evaluate(()=>caches.keys())).includes('gamesense-estate-v1'),'nothing left on the phone');
 await ctx.close();
 {
  const mctx=await context(member),mpage=await open(mctx);
  await mpage.goto(base+'/map');await mpage.locator('.map-pin').first().waitFor({timeout:20000});
  await sheet(mpage);
  assert.equal(await mpage.locator('.msheet-box').count(),0,'a member downloads, and doesn’t set the box');
  await mpage.getByRole('button',{name:'Download the estate for offline',disabled:false}).waitFor();
  await mctx.close();
 }
 await call(admin,'/estate/box',{method:'DELETE'});

 // ── 5. Pictures that never come (R4FE-3): one fallback, then a notice, never a swap
 //       back and forth; and with no signal no turn to Esri's pictures at all ──
 {
  const c5=await context(admin);
  await c5.unrouteAll({behavior:'ignoreErrors'});
  await c5.route(/ign\.es|idee\.es|arcgisonline|catastro/,r=>r.abort('internetdisconnected'));
  const p5=await open(c5);
  await p5.goto(base+'/map');await ready(p5);
  // An estate saved on this phone (its note; none of its pictures are here), wider
  // than the view, and only partly downloaded.
  const wide={south:estate.box.south-.05,west:estate.box.west-.05,north:estate.box.north+.05,east:estate.box.east+.05};
  await p5.evaluate(async b=>{const c=await caches.open('gamesense-estate-v1');await c.put('/__gamesense/estate-offline.json',new Response(JSON.stringify({base:'aerial',box:b,minZoom:11,maxZoom:18,tiles:100,missing:0,bytes:1e6,photos:0,at:new Date().toISOString(),partial:true,planned:900}),{headers:{'Content-Type':'application/json'}}))},wide);
  await p5.reload();await p5.locator('.map-pin').first().waitFor({timeout:20000});
  const seen=await watch(p5,14000);
  assert.ok(!seen.some(t=>/so this is the Aerial saved on this phone/.test(t)),`no swap back to the base that already failed (${JSON.stringify(seen)})`);
  assert.match(seen[seen.length-1],/Part of the map picture didn’t load/,`it settles on the notice (${JSON.stringify(seen)})`);
  // No signal: the map saved on the phone or nothing; never Esri's.
  await c5.setOffline(true);net.mode='drop';
  await p5.goto(base+'/map').catch(()=>{});await p5.locator('.map-pin').first().waitFor({timeout:20000});
  const off=await watch(p5,10000);
  assert.ok(!off.some(t=>/world/.test(t)),`with no signal the map never turns to Esri’s (${JSON.stringify(off)})`);
  assert.match(off[off.length-1],/No signal, and this part of the estate isn’t saved on this phone\./,JSON.stringify(off));
  net.mode='pass';
  await c5.close();
 }

 // ── 6. The LiDAR map: saved like the others once our server has drawn it, and there
 //       with no signal, also when a newer drawing has been named since ──
 {
  const b=estate.box;lidar.relief={version:'a83ab8b125d9',box:{south:b.south-.02,west:b.west-.02,north:b.north+.02,east:b.east+.02},min_zoom:11,max_zoom:16,
   far:{box:{south:b.south-.2,west:b.west-.25,north:b.north+.2,east:b.east+.25},min_zoom:8,max_zoom:12},
   ground:{box:{south:b.south-.2,west:b.west-.25,north:b.north+.2,east:b.east+.25},min_zoom:8,max_zoom:13}};
  const c6=await context(admin);
  // The country's grey one is away all along: on the estate nobody misses it.
  await c6.route(/idee\.es/,r=>r.abort('internetdisconnected'));
  await c6.addInitScript(()=>localStorage.setItem('gs_map_base','lidar'));
  const p6=await open(c6);
  await p6.goto(base+'/map');await ready(p6);
  await p6.reload();await p6.locator('.map-pin').first().waitFor({timeout:20000});
  await sheet(p6);await status(p6);
  assert.deepEqual(await p6.locator('.msheet-offline [role=radio]').allInnerTexts(),['Aerial','Topo','LiDAR']);
  assert.equal(await p6.locator('.msheet-offline [role=radio][aria-checked=true]').innerText(),'LiDAR','the map on the screen is the one offered');
  lidar.asked.length=0;tiles.length=0;
  await p6.getByRole('button',{name:'Download the estate for offline'}).click();
  await p6.waitForFunction(()=>/^Estate map saved on this phone/.test(document.querySelector('.msheet-offline .msheet-status')?.textContent||''),null,{timeout:120000,polling:250});
  assert.ok(lidar.asked.length>20&&lidar.asked.every(t=>t.auth&&t.v==='a83ab8b125d9'&&t.z>=11&&t.z<=16&&touches(t,b)),`its own squares, of the estate (${lidar.asked.length})`);
  assert.equal(tiles.filter(u=>/idee|ign\.es/.test(u)).length,0,'and nobody else’s');
  assert.ok(lidar.ground.length>5&&lidar.ground.every(t=>t.auth&&t.z>=8&&t.z<=13&&touches(t,b)),`and the hills for 3D (${lidar.ground.length})`);
  await signal(c6,false);
  await p6.goto(base+'/map').catch(()=>{});await p6.locator('.map-pin').first().waitFor({timeout:20000});await p6.waitForTimeout(2500);
  const there=await painted(p6);assert.ok(there>.95,`with no signal the LiDAR map shows (${Math.round(there*100)}% of the map)`);
  assert.doesNotMatch(await notices(p6),/didn’t load|needs signal|isn’t saved/);
  const t=lidar.asked[0],newer=await p6.evaluate(async u=>(await fetch(u)).status,`/api/map/relief/${t.z}/${t.x}/${t.y}?v=b00000000001`);
  assert.equal(newer,200,'an earlier drawing is still the ground');
  // In 3D there as well: the hills are on the phone.
  const h=lidar.ground.at(-1);assert.equal(await p6.evaluate(async u=>(await fetch(u)).status,`/api/map/relief/ground/${h.z}/${h.x}/${h.y}?v=a83ab8b125d9`),200);
  await p6.getByRole('button',{name:'See the hills in 3D'}).click();await p6.waitForTimeout(2500);
  assert.ok(await painted(p6)>.6,'leaning, with no signal, the map is there');assert.doesNotMatch(await notices(p6),/didn’t load|needs signal|isn’t saved/);
  await signal(c6,true);await c6.close();lidar.relief=null;
 }
 assert.deepEqual(errors,[]);
 console.log('PASS: the estate saved on a phone (box, zooms 11-18, IGN only, status line with size and age, no double downloads, carries on with the sheet closed, Stop leaves a part that can be finished or removed), the map with no signal (pictures, every pin, camera sheets with photos, an honest age line, "This close needs signal"), a link that never answers (saved camera sheet), an earlier night’s copy without its wind, the admin’s box, remove, no base swapping and no Esri with no signal, and the LiDAR map saved and shown the same way.');
 } finally { held.forEach(r=>{try{r.destroy()}catch{}});await browser.close(); server.close() }
})().catch(e=>{console.error(e);process.exit(1)});
