import sharp from 'sharp';
// Usage: CAM_URL=https://your-project.vercel.app DEVICE_TOKEN=... DASHBOARD_PASSWORD=... node test/e2e.mjs
// Simulates the board against a deployed dashboard and checks every API path. Leaves no photo behind.
const env = process.env;
const U = env.CAM_URL;
if (!U || !env.DEVICE_TOKEN || !env.DASHBOARD_PASSWORD) { console.error('set CAM_URL, DEVICE_TOKEN, DASHBOARD_PASSWORD'); process.exit(2); }
const D = { authorization: 'Bearer ' + env.DEVICE_TOKEN };
const mk = (w,h,c) => sharp({create:{width:w,height:h,channels:3,background:c}}).jpeg({quality:80}).toBuffer();
const ok = (n,c,x='') => console.log((c?'PASS':'FAIL'), n, x);

// bad device token
let r = await fetch(U+'/api/device/poll',{method:'POST',headers:{authorization:'Bearer nope'}}); ok('device bad token rejected', r.status===401);
// login
r = await fetch(U+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:env.DASHBOARD_PASSWORD})});
const cookie = r.headers.get('set-cookie').split(';')[0]; ok('login', r.ok);
const C = { cookie };
// poll w/ status
r = await fetch(U+'/api/device/poll',{method:'POST',headers:{...D,'x-status':JSON.stringify({fw:'test',rssi:-60,cfg:{res:'VGA',q:12}})}});
let j = await r.json(); ok('device poll', j.ok, JSON.stringify(j));
r = await fetch(U+'/api/status',{headers:C}); j = await r.json(); ok('status online + status stored', j.online && j.status?.rssi===-60, JSON.stringify(j).slice(0,160));
// frames
const f1 = await mk(640,480,{r:200,g:30,b:30});
let t=Date.now(); r = await fetch(U+'/api/device/frame',{method:'POST',headers:{...D,'content-type':'image/jpeg','x-w':'640','x-h':'480'},body:f1}); j=await r.json();
ok('frame upload', j.ok, `${Date.now()-t}ms watch=${j.watch}`);
t=Date.now(); r = await fetch(U+'/api/live?after=0',{headers:C}); const b=Buffer.from(await r.arrayBuffer());
ok('live returns same bytes', r.status===200 && b.equals(f1), `${Date.now()-t}ms id=${r.headers.get('x-frame-id')}`);
const id = r.headers.get('x-frame-id');
r = await fetch(U+'/api/live?after='+id,{headers:C}); ok('live 204 when no newer', r.status===204);
// next frame must now report watch=true
const f2 = await mk(640,480,{r:20,g:200,b:30});
r = await fetch(U+'/api/device/frame',{method:'POST',headers:{...D,'x-w':'640','x-h':'480'},body:f2}); j=await r.json(); ok('device sees watch=true', j.watch===true);
r = await fetch(U+'/api/live?after='+id,{headers:C}); ok('new frame served', r.status===200 && Buffer.from(await r.arrayBuffer()).equals(f2));
// timing of a few round trips
let times=[]; for(let i=0;i<6;i++){ const s=Date.now(); await fetch(U+'/api/device/frame',{method:'POST',headers:{...D},body:f1}); times.push(Date.now()-s);} console.log('frame POST ms', times.join(' '));
// command flow
r = await fetch(U+'/api/command',{method:'POST',headers:{...C,'content-type':'application/json'},body:JSON.stringify({type:'photo',res:'QSXGA',q:8})}); j=await r.json(); ok('command accepted', j.ok, JSON.stringify(j)); const seq=j.seq;
r = await fetch(U+'/api/command',{method:'POST',headers:{...C,'content-type':'application/json'},body:JSON.stringify({type:'evil',x:1})}); ok('bad command rejected', r.status===400);
r = await fetch(U+'/api/device/poll',{method:'POST',headers:D}); j=await r.json(); ok('device receives photo cmd', j.cmds?.some(c=>c.seq===seq&&c.type==='photo'&&c.res==='QSXGA'), JSON.stringify(j.cmds));
// photo upload (big, like the real thing)
const big = await sharp({create:{width:2592,height:1944,channels:3,noise:{type:'gaussian',mean:128,sigma:60}}}).jpeg({quality:80}).toBuffer();
console.log('photo bytes', big.length);
t=Date.now(); r = await fetch(U+'/api/device/photo',{method:'POST',headers:{...D,'x-w':'2592','x-h':'1944','x-ack':String(seq)},body:big}); j=await r.json(); ok('photo upload', j.ok&&j.name, `${Date.now()-t}ms ${j.name} cmdsLeft=${j.cmds?.length}`);
// list, thumb, full, delete
r = await fetch(U+'/api/photos',{headers:C}); j=await r.json(); ok('photos list', j.photos?.[0]?.name===j.photos?.[0]?.name && j.photos.length>=1, JSON.stringify(j.photos?.[0]));
const name = j.photos[0].name;
t=Date.now(); r = await fetch(U+'/api/photo?w=480&name='+encodeURIComponent(name),{headers:C}); let tb=Buffer.from(await r.arrayBuffer()); ok('thumbnail resized', r.ok && tb.length<big.length/4 && tb.length>1000, `${tb.length}B ${Date.now()-t}ms`);
r = await fetch(U+'/api/photo?name='+encodeURIComponent(name),{headers:C}); tb=Buffer.from(await r.arrayBuffer()); ok('full photo identical', r.ok && tb.equals(big));
r = await fetch(U+'/api/photo?name='+encodeURIComponent(name)); ok('photo needs auth', r.status===401);
r = await fetch(U+'/api/photo?name=../../etc/passwd',{headers:C}); ok('bad name rejected', r.status===400);
r = await fetch(U+'/api/photo?name='+encodeURIComponent(name),{method:'DELETE',headers:C}); ok('delete', r.ok);
r = await fetch(U+'/api/photos',{headers:C}); j=await r.json(); ok('gone after delete', !j.photos.some(p=>p.name===name));
