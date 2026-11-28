// Turbo Bike 3D — backend akun, saldo & top-up (tanpa dependensi, Node 18+)
// Jalankan: MIDTRANS_SERVER_KEY=xxx SECRET=string-acak-panjang node server.js
const http=require('http'),crypto=require('crypto'),fs=require('fs'),path=require('path');
const PORT=process.env.PORT||3000;
const SECRET=process.env.SECRET||'GANTI-SECRET-INI-DI-PRODUKSI';
const MT_KEY=process.env.MIDTRANS_SERVER_KEY||'';
const MT_URL=process.env.MIDTRANS_PROD==='1'?'https://app.midtrans.com':'https://app.sandbox.midtrans.com';
const DEMO_PAY=process.env.DEMO_PAY==='1';              // 1 = diamond langsung ditambah tanpa bayar (uji coba saja)
const DB_FILE=process.env.DB_FILE||path.join(__dirname,'data.json');

const BIKES={city:{p:0},mtb:{p:700,c:'coin'},road:{p:1800,c:'coin'},bmx:{p:60,c:'dia'},neon:{p:160,c:'dia'},gold:{p:320,c:'dia'}};
const PACKS={50:10000,150:28000,400:72000,1000:170000}; // harga ditentukan di server
const REWARD=[350,220,130,70];
const MIN_RACE_SEC=30;
// OWNER: nama di OWNER_NAMES (pisahkan koma) jadi owner: semua sepeda, saldo besar, panel admin.
// Nama itu DILINDUNGI: hanya bisa didaftarkan dengan password = OWNER_KEY (min. 8 karakter), jadi orang lain tidak bisa merebutnya.
const OWNERS=(process.env.OWNER_NAMES||'').toLowerCase().split(',').map(x=>x.trim()).filter(Boolean);
const OWNER_KEY=process.env.OWNER_KEY||'';
const isOwner=k=>OWNERS.includes(k);

/* ---------- penyimpanan JSON (ganti ke database sungguhan jika ramai) ---------- */
let DB={users:{},orders:{},races:{}};
try{DB=Object.assign(DB,JSON.parse(fs.readFileSync(DB_FILE,'utf8')))}catch(e){}
let saveT=null;
function save(){clearTimeout(saveT);saveT=setTimeout(()=>{const t=DB_FILE+'.tmp';fs.writeFileSync(t,JSON.stringify(DB));fs.renameSync(t,DB_FILE)},200)}
process.on('SIGINT',()=>{try{fs.writeFileSync(DB_FILE,JSON.stringify(DB))}catch(e){}process.exit()});

/* ---------- util ---------- */
const hex=c=>/^#[0-9a-f]{6}$/i.test(c);
const hashPw=(pw,salt)=>crypto.scryptSync(pw,salt,32).toString('hex');
const sign=s=>crypto.createHmac('sha256',SECRET).update(s).digest('base64url');
function makeToken(u){const b=Buffer.from(JSON.stringify({u,e:Date.now()+30*864e5})).toString('base64url');return b+'.'+sign(b)}
function readToken(t){try{const[b,s]=String(t).split('.');if(!b||!s||sign(b)!==s)return null;const p=JSON.parse(Buffer.from(b,'base64url'));return p.e>Date.now()?p.u:null}catch(e){return null}}
const profile=u=>{const o=isOwner(u.name.toLowerCase());if(o){u.owned=Object.keys(BIKES);u.coins=Math.max(u.coins,999999999);u.diamonds=Math.max(u.diamonds,999999)}return pf(u,o)};
const pf=(u,o)=>({owner:o,name:u.name,coins:u.coins,diamonds:u.diamonds,owned:u.owned,bike:u.bike,frame:u.frame,rider:u.rider,races:u.races,wins:u.wins});
const hits={};function limited(ip,key,max,ms){const k=ip+key,n=Date.now();hits[k]=(hits[k]||[]).filter(t=>n-t<ms);if(hits[k].length>=max)return true;hits[k].push(n);return false}

function body(req){return new Promise((res,rej)=>{let d='';req.on('data',c=>{d+=c;if(d.length>20000){rej(0);req.destroy()}});req.on('end',()=>{try{res(d?JSON.parse(d):{})}catch(e){rej(0)}})})}
function send(res,code,obj){res.writeHead(code,{'Content-Type':'application/json','Access-Control-Allow-Origin':process.env.ALLOWED_ORIGIN||'*','Access-Control-Allow-Headers':'Content-Type,Authorization','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});res.end(code===204?undefined:JSON.stringify(obj))}
const err=(res,code,m)=>send(res,code,{ok:false,error:m});

/* ---------- routes ---------- */
const routes={};
routes['POST /api/register']=async(req,res,b,ip)=>{
  if(limited(ip,'reg',10,36e5))return err(res,429,'Terlalu banyak percobaan');
  const name=String(b.name||'').trim(),pw=String(b.password||'');
  if(!/^[A-Za-z0-9_ ]{3,12}$/.test(name))return err(res,400,'Nama 3–12 karakter (huruf, angka, spasi, _)');
  if(pw.length<6||pw.length>64)return err(res,400,'Password minimal 6 karakter');
  const k=name.toLowerCase();if(DB.users[k])return err(res,409,'Nama sudah dipakai');
  if(isOwner(k)&&(OWNER_KEY.length<8||pw!==OWNER_KEY))return err(res,403,'Nama ini dilindungi (khusus owner)');
  const salt=crypto.randomBytes(16).toString('hex');
  DB.users[k]={name,salt,hash:hashPw(pw,salt),coins:500,diamonds:0,owned:['city'],bike:'city',frame:'#e53935',rider:'#1e88e5',races:0,wins:0,created:Date.now()};
  save();send(res,200,{ok:true,token:makeToken(k),profile:profile(DB.users[k])});
};
routes['POST /api/login']=async(req,res,b,ip)=>{
  if(limited(ip,'login',20,10*6e4))return err(res,429,'Terlalu banyak percobaan, coba lagi nanti');
  const k=String(b.name||'').trim().toLowerCase(),u=DB.users[k];
  if(!u||!crypto.timingSafeEqual(Buffer.from(hashPw(String(b.password||''),u.salt)),Buffer.from(u.hash)))return err(res,401,'Nama atau password salah');
  send(res,200,{ok:true,token:makeToken(k),profile:profile(u)});
};
// ---- butuh login ----
const authed={};
authed['GET /api/me']=(u,b,res)=>send(res,200,{ok:true,profile:profile(u)});
authed['POST /api/buy']=(u,b,res)=>{
  const bk=BIKES[b.bike];if(!bk)return err(res,400,'Sepeda tidak ada');if(u.owned.includes(b.bike))return err(res,400,'Sudah dimiliki');
  const f=bk.c==='dia'?'diamonds':'coins';if(u[f]<bk.p)return err(res,402,bk.c==='dia'?'Diamond kurang':'Koin kurang');
  u[f]-=bk.p;u.owned.push(b.bike);u.bike=b.bike;save();send(res,200,{ok:true,profile:profile(u)});
};
authed['POST /api/equip']=(u,b,res)=>{if(!u.owned.includes(b.bike))return err(res,400,'Belum dimiliki');u.bike=b.bike;save();send(res,200,{ok:true,profile:profile(u)})};
authed['POST /api/colors']=(u,b,res)=>{if(!hex(b.frame)||!hex(b.rider))return err(res,400,'Warna tidak valid');u.frame=b.frame;u.rider=b.rider;save();send(res,200,{ok:true,profile:profile(u)})};
authed['POST /api/exchange']=(u,b,res)=>{if(u.diamonds<10)return err(res,402,'Diamond kurang');u.diamonds-=10;u.coins+=1200;save();send(res,200,{ok:true,profile:profile(u)})};
authed['POST /api/race/start']=(u,b,res)=>{
  const id=crypto.randomBytes(8).toString('hex');DB.races[id]={u:u.name.toLowerCase(),t:Date.now(),done:false};
  for(const k in DB.races)if(Date.now()-DB.races[k].t>36e5)delete DB.races[k];save();send(res,200,{ok:true,raceId:id});
};
authed['POST /api/race/finish']=(u,b,res)=>{
  const r=DB.races[b.raceId];if(!r||r.u!==u.name.toLowerCase()||r.done)return err(res,400,'Race tidak valid');
  const el=(Date.now()-r.t)/1000,pos=Math.round(+b.pos);
  if(!(pos>=1&&pos<=4)||el<MIN_RACE_SEC||!(+b.time>=MIN_RACE_SEC))return err(res,400,'Hasil tidak valid');
  r.done=true;const coins=REWARD[pos-1]||50,dia=pos===1?1:0;
  u.coins+=coins;u.diamonds+=dia;u.races++;if(pos===1)u.wins++;save();send(res,200,{ok:true,coins,dia,profile:profile(u)});
};
authed['POST /api/admin/grant']=(u,b,res)=>{
  if(!isOwner(u.name.toLowerCase()))return err(res,403,'Khusus owner');
  const t=DB.users[String(b.name||'').trim().toLowerCase()];if(!t)return err(res,404,'Pemain tidak ditemukan');
  const d=clamp(+b.diamonds||0),c=clamp(+b.coins||0);t.diamonds=Math.max(0,t.diamonds+d);t.coins=Math.max(0,t.coins+c);save();
  send(res,200,{ok:true,target:{name:t.name,diamonds:t.diamonds,coins:t.coins}});
};
authed['GET /api/admin/stats']=(u,b,res)=>{
  if(!isOwner(u.name.toLowerCase()))return err(res,403,'Khusus owner');
  const paid=Object.values(DB.orders).filter(o=>o.status==='paid');
  send(res,200,{ok:true,users:Object.keys(DB.users).length,paid:paid.length,revenue:paid.reduce((a,o)=>a+o.amount,0)});
};
const clamp=v=>Math.max(-1e7,Math.min(1e7,Math.round(v)));
authed['POST /api/pay']=async(u,b,res)=>{
  const d=+b.diamonds,amount=PACKS[d];if(!amount)return err(res,400,'Paket tidak ada');
  const orderId='DIA-'+crypto.randomBytes(6).toString('hex');
  DB.orders[orderId]={u:u.name.toLowerCase(),d,amount,status:'pending',t:Date.now()};save();
  if(DEMO_PAY&&!MT_KEY){DB.orders[orderId].status='paid';u.diamonds+=d;save();return send(res,200,{ok:true,demo:true,profile:profile(u)})}
  if(!MT_KEY)return err(res,503,'Payment belum dikonfigurasi di server');
  const r=await fetch(MT_URL+'/snap/v1/transactions',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json',Authorization:'Basic '+Buffer.from(MT_KEY+':').toString('base64')},
    body:JSON.stringify({transaction_details:{order_id:orderId,gross_amount:amount},item_details:[{id:'dia'+d,price:amount,quantity:1,name:d+' Diamond'}],customer_details:{first_name:u.name}})});
  const j=await r.json();if(!j.redirect_url)return err(res,502,'Gagal membuat transaksi');
  send(res,200,{ok:true,redirect_url:j.redirect_url,orderId});
};
// ---- webhook Midtrans (tanpa login, diverifikasi dengan signature) ----
routes['POST /api/webhook']=async(req,res,n)=>{
  if(!MT_KEY)return res.writeHead(503).end();
  const sig=crypto.createHash('sha512').update(String(n.order_id)+String(n.status_code)+String(n.gross_amount)+MT_KEY).digest('hex');
  if(sig!==n.signature_key)return res.writeHead(403).end();
  const o=DB.orders[n.order_id];if(!o)return res.writeHead(404).end();
  const ok=n.transaction_status==='settlement'||(n.transaction_status==='capture'&&n.fraud_status!=='challenge');
  if(ok&&o.status!=='paid'&&Math.round(+n.gross_amount)===o.amount){const u=DB.users[o.u];if(u){u.diamonds+=o.d;o.status='paid';save()}}
  else if(['expire','cancel','deny'].includes(n.transaction_status)&&o.status==='pending'){o.status='failed';save()}
  res.writeHead(200).end('OK');
};

http.createServer(async(req,res)=>{
  const ip=req.socket.remoteAddress,url=req.url.split('?')[0],key=req.method+' '+url;
  if(req.method==='OPTIONS')return send(res,204,{});
  try{
    const b=req.method==='POST'?await body(req):{};
    if(routes[key])return await routes[key](req,res,b,ip);
    if(authed[key]){
      const k=readToken((req.headers.authorization||'').replace('Bearer ',''));const u=k&&DB.users[k];
      if(!u)return err(res,401,'Sesi habis, silakan login lagi');
      return await authed[key](u,b,res);
    }
    err(res,404,'Not found');
  }catch(e){console.error(e);err(res,500,'Server error')}
}).listen(PORT,()=>console.log('Turbo Bike API di port',PORT,MT_KEY?'(Midtrans aktif)':'(Midtrans BELUM diisi)'));
