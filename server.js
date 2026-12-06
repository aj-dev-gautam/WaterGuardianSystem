'use strict';

// Smart Water Guardian: account-aware API + static web server.
const http = require('node:http');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const DATA_DIR = process.env.WATER_GUARDIAN_DATA_DIR || ((process.env.VERCEL || process.env.NETLIFY) ? path.join('/tmp', 'smart-water-guardian-data') : path.join(ROOT, 'data'));
const DB_FILE = path.join(DATA_DIR, 'store.json');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const MIME = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.svg':'image/svg+xml', '.ico':'image/x-icon' };
const ZONES = [
  { id:'hostel-a', name:'Hostel A', category:'Hostel', baseline:8000, current:12500, tankLevel:62, sensors:4 },
  { id:'academic-block-1', name:'Academic Block 1', category:'Academic', baseline:11000, current:11450, tankLevel:78, sensors:6 },
  { id:'canteen', name:'Central Canteen', category:'Canteen', baseline:6500, current:7900, tankLevel:41, sensors:3 },
  { id:'research-labs', name:'Research Labs', category:'Labs', baseline:5200, current:4980, tankLevel:86, sensors:5 },
  { id:'gardens', name:'Gardens & Sports', category:'Open Areas', baseline:4300, current:4760, tankLevel:55, sensors:3 },
  { id:'washrooms', name:'Washroom Block', category:'Washrooms', baseline:3600, current:3350, tankLevel:92, sensors:4 }
];
let db = { users:[], reports:[], thresholds:{ warning:15, critical:30, overflow:95 } };
let writeQueue = Promise.resolve();
const isNetlifyFunction = () => Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT);
let netlifyStore;
function getNetlifyStore() {
  if (!isNetlifyFunction()) return null;
  if (!netlifyStore) netlifyStore = require('@netlify/blobs').getStore({ name:'smart-water-guardian' });
  return netlifyStore;
}
const defaultThresholds = () => ({ warning:15, critical:30, overflow:95 });
const defaultNotifications = () => ({ inApp:true, email:false, sms:false });

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', ...headers });
  res.end(JSON.stringify(body));
};
const fail = (res, status, message) => json(res, status, { error:message });
const publicUser = ({ id, name, email, role, setupComplete, isDemo }) => ({ id, name, email, role, setupComplete:!!setupComplete, isDemo:!!isDemo });
const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 64).toString('hex');
const makeHash = password => { const salt = crypto.randomBytes(16).toString('hex'); return { salt, passwordHash:hashPassword(password, salt) }; };

function saveDb() {
  const snapshot = JSON.stringify(db, null, 2);
  writeQueue = writeQueue.then(async () => {
    const store = getNetlifyStore();
    if (store) return store.setJSON('database', JSON.parse(snapshot));
    const tmp = DB_FILE + '.tmp';
    await fs.mkdir(DATA_DIR, { recursive:true });
    await fs.writeFile(tmp, snapshot, { mode:0o600 });
    await fs.rename(tmp, DB_FILE);
  });
  return writeQueue;
}
async function loadDb() {
  const store = getNetlifyStore();
  if (store) {
    const stored = await store.get('database', { type:'json' });
    if (stored) db = stored;
  } else {
    await fs.mkdir(DATA_DIR, { recursive:true });
    try { db = JSON.parse(await fs.readFile(DB_FILE, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  if (!Array.isArray(db.users)) db.users = [];
  if (!Array.isArray(db.reports)) db.reports = [];
  let migrated = false;
  if (!db.sessions || typeof db.sessions !== 'object' || Array.isArray(db.sessions)) { db.sessions = {}; migrated = true; }
  for (const [token,session] of Object.entries(db.sessions)) {
    if (session && typeof session==='object' && session.expiresAt && session.expiresAt < Date.now()) { delete db.sessions[token]; migrated = true; }
  }
  if (!db.thresholds) db.thresholds = defaultThresholds();
  for (const user of db.users) {
    if (!Array.isArray(user.zones)) { user.zones = []; migrated = true; }
    if (!Array.isArray(user.readings)) { user.readings = []; migrated = true; }
    if (!user.thresholds) { user.thresholds = defaultThresholds(); migrated = true; }
    if (!user.notifications) { user.notifications = defaultNotifications(); migrated = true; }
    if (typeof user.setupComplete !== 'boolean') { user.setupComplete = user.email === 'demo@gniot.net.in'; migrated = true; }
    if (user.email === 'demo@gniot.net.in' && !user.isDemo) { user.isDemo = true; migrated = true; }
    if (user.email === 'demo@gniot.net.in' && !user.zones.length) {
      user.zones = ZONES.map(z => ({ id:z.id, name:z.name, category:z.category, baseline:z.baseline, current:z.current, tankLevel:z.tankLevel, sensors:z.sensors }));
      user.setupComplete = true;
      user.isDemo = true;
      migrated = true;
    }
  }
  if (!db.users.some(u => u.email === 'demo@gniot.net.in')) {
    db.users.push({ id:crypto.randomUUID(), name:'Campus Administrator', email:'demo@gniot.net.in', role:'Facility Administrator', ...makeHash('Water@1234'), createdAt:new Date().toISOString(), setupComplete:true, isDemo:true, zones:ZONES.map(z => ({ id:z.id, name:z.name, category:z.category, baseline:z.baseline, current:z.current, tankLevel:z.tankLevel, sensors:z.sensors })), readings:[], thresholds:defaultThresholds(), notifications:defaultNotifications() });
    migrated = true;
  }
  if (migrated) await saveDb();
}
function cookie(res, token) {
  res.setHeader('Set-Cookie', `swg_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${token ? 604800 : 0}${(process.env.VERCEL || process.env.NETLIFY) ? '; Secure' : ''}`);
}
function currentUser(req) {
  const token = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('swg_session='))?.slice(12);
  const stored=token && db.sessions && db.sessions[token];
  const session=typeof stored==='string' ? {userId:stored,expiresAt:0} : stored;
  if (!session || (session.expiresAt && session.expiresAt < Date.now())) return null;
  return db.users.find(u => u.id === session.userId);
}
function requireUser(req, res) {
  const user = currentUser(req);
  if (!user) fail(res, 401, 'Please sign in again.');
  return user;
}
async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 32_768) throw Object.assign(new Error('Request is too large.'), { status:413 });
  }
  try { return body ? JSON.parse(body) : {}; }
  catch { throw Object.assign(new Error('Request body must be valid JSON.'), { status:400 }); }
}
function safeEqual(a, b) {
  const x = Buffer.from(a || '', 'hex'), y = Buffer.from(b || '', 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

async function api(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok:true, service:'Smart Water Guardian API' });
  if (req.method === 'POST' && url.pathname === '/api/auth/signup') {
    const body = await readBody(req), email = String(body.email || '').trim().toLowerCase();
    const name = String(body.name || '').trim(), password = String(body.password || ''), role = String(body.role || 'Facility Administrator');
    if (name.length < 3 || name.length > 80) return fail(res, 400, 'Name must be 3 to 80 characters.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return fail(res, 400, 'Enter a valid email address.');
    if (password.length < 8 || password.length > 128) return fail(res, 400, 'Password must be 8 to 128 characters.');
    if (db.users.some(u => u.email === email)) return fail(res, 409, 'An account with this email already exists.');
    const user = { id:crypto.randomUUID(), name, email, role:['Student / Reporter','Facility Administrator'].includes(role) ? role : 'Facility Administrator', ...makeHash(password), createdAt:new Date().toISOString(), setupComplete:false, isDemo:false, zones:[], readings:[], thresholds:defaultThresholds(), notifications:defaultNotifications() };
    db.users.push(user); await saveDb();
    const token=crypto.randomBytes(32).toString('hex'); db.sessions[token]={userId:user.id,expiresAt:Date.now()+604800000}; await saveDb(); cookie(res,token);
    return json(res,201,{user:publicUser(user)});
  }
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    const body = await readBody(req), email = String(body.email || '').trim().toLowerCase(), password = String(body.password || '');
    const user = db.users.find(u => u.email === email);
    if (!user || !safeEqual(hashPassword(password, user.salt), user.passwordHash)) return fail(res, 401, 'Email or password is incorrect.');
    const token=crypto.randomBytes(32).toString('hex'); db.sessions[token]={userId:user.id,expiresAt:Date.now()+604800000}; await saveDb(); cookie(res,token);
    return json(res,200,{user:publicUser(user)});
  }
  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    const token = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('swg_session='))?.slice(12);
    if (token) { delete db.sessions[token]; await saveDb(); } cookie(res,'');
    return json(res,200,{ok:true});
  }
  if (req.method === 'GET' && url.pathname === '/api/auth/session') {
    const user = currentUser(req); return user ? json(res, 200, { user:publicUser(user) }) : fail(res, 401, 'Not signed in.');
  }
  if (!url.pathname.startsWith('/api/')) return false;
  const user = requireUser(req, res); if (!user) return true;

  if (req.method === 'GET' && url.pathname === '/api/setup') {
    return json(res, 200, { complete:!!user.setupComplete, zones:user.zones || [], thresholds:user.thresholds || defaultThresholds(), notifications:user.notifications || defaultNotifications(), isDemo:!!user.isDemo });
  }
  if (req.method === 'POST' && url.pathname === '/api/account/reset') {
    const body=await readBody(req), scope=body.scope;
    if (!['usage','all'].includes(scope) || body.confirmation !== 'RESET') return fail(res,400,'Choose what to reset and type RESET to confirm.');
    if (user.isDemo) return fail(res,403,'The shared demo account cannot be reset. Create an account to manage your own data.');
    const removedReadings=(user.readings || []).length;
    const removedReports=db.reports.filter(report=>report.userId===user.id).length;
    user.readings=[];
    user.zones=(user.zones || []).map(zone=>({...zone,current:Number(zone.baseline)||0,tankLevel:null}));
    db.reports=db.reports.filter(report=>report.userId!==user.id);
    if (scope==='all') {
      user.zones=[];
      user.setupComplete=false;
      user.thresholds=defaultThresholds();
      user.notifications=defaultNotifications();
    }
    await saveDb();
    return json(res,200,{ok:true,scope,removedReadings,removedReports,complete:!!user.setupComplete,zones:user.zones,thresholds:user.thresholds,notifications:user.notifications,isDemo:false});
  }  if (req.method === 'PUT' && url.pathname === '/api/setup') {
    const body=await readBody(req), incoming=Array.isArray(body.zones) ? body.zones : [];
    if (!incoming.length || incoming.length > 50) return fail(res,400,'Add between 1 and 50 monitored blocks.');
    const ids=new Set();
    const zones=[];
    const timestamp=body.recordedAt && !Number.isNaN(Date.parse(body.recordedAt)) ? new Date(body.recordedAt).toISOString() : new Date().toISOString();
    for (const item of incoming) {
      const name=String(item.name || '').trim().slice(0,100), category=String(item.category || 'Other').trim().slice(0,60);
      const baseline=Number(item.baseline), current=Number(item.current), tankLevel=item.tankLevel === '' || item.tankLevel == null ? null : Number(item.tankLevel);
      if (name.length < 2 || !Number.isFinite(baseline) || baseline <= 0 || baseline > 10000000 || !Number.isFinite(current) || current < 0 || current > 10000000 || (tankLevel !== null && (!Number.isInteger(tankLevel) || tankLevel < 0 || tankLevel > 100))) return fail(res,400,'Each block needs a name, daily baseline and valid current usage.');
      const slug=name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
      const id=String(item.id || slug || ('block-'+crypto.randomUUID())).slice(0,100);
      if (ids.has(id)) return fail(res,400,'Each monitored block must be unique.');
      ids.add(id);
      zones.push({ id, name, category, baseline, current, tankLevel, sensors:0 });
      if (!Array.isArray(user.readings)) user.readings=[];
      const previousZone=(user.zones||[]).find(z=>z.id===id);
      if (!previousZone || Number(previousZone.current)!==current) user.readings.push({ id:crypto.randomUUID(), zoneId:id, amount:current, recordedAt:timestamp, note:'Initial usage entered during setup', createdAt:new Date().toISOString() });
    }
    const thresholds=body.thresholds || {};
    const warning=Number(thresholds.warning ?? user.thresholds?.warning ?? 15), critical=Number(thresholds.critical ?? user.thresholds?.critical ?? 30), overflow=Number(thresholds.overflow ?? user.thresholds?.overflow ?? 95);
    if (![warning,critical,overflow].every(Number.isInteger) || warning<5 || warning>40 || critical<=warning || critical>70 || overflow<70 || overflow>100) return fail(res,400,'Set valid thresholds: critical must exceed warning.');
    const channels=body.notifications || {};
    user.zones=zones; user.thresholds={warning,critical,overflow};
    user.notifications={inApp:channels.inApp!==false,email:!!channels.email,sms:!!channels.sms};
    user.setupComplete=true;
    await saveDb();
    return json(res,200,{complete:true,zones:user.zones,thresholds:user.thresholds,notifications:user.notifications});
  }
  if (req.method === 'GET' && url.pathname === '/api/readings') {
    return json(res,200,{readings:(user.readings || []).slice().sort((a,b)=>b.recordedAt.localeCompare(a.recordedAt)),zones:user.zones || []});
  }
  if (req.method === 'POST' && url.pathname === '/api/readings') {
    const body=await readBody(req), zone=(user.zones || []).find(z=>z.id===String(body.zoneId || ''));
    const amount=Number(body.amount), recordedAt=body.recordedAt ? new Date(body.recordedAt) : new Date();
    if (!zone) return fail(res,400,'Choose a monitored block.');
    if (!Number.isFinite(amount) || amount<0 || amount>10000000) return fail(res,400,'Enter a valid water amount in litres.');
    if (Number.isNaN(recordedAt.getTime()) || recordedAt.getTime()>Date.now()+86400000) return fail(res,400,'Choose a valid reading date.');
    const reading={id:crypto.randomUUID(),zoneId:zone.id,amount,recordedAt:recordedAt.toISOString(),note:String(body.note || '').trim().slice(0,500),createdAt:new Date().toISOString()};
    user.readings=Array.isArray(user.readings)?user.readings:[];
    user.readings.unshift(reading); zone.current=amount;
    await saveDb();
    return json(res,201,{reading});
  }
  if (req.method === 'GET' && url.pathname === '/api/usage/history') {
    const from=url.searchParams.get('from'), to=url.searchParams.get('to'), zoneId=url.searchParams.get('zoneId');
    const fromTime=from ? Date.parse(from+'T00:00:00') : -Infinity, toTime=to ? Date.parse(to+'T23:59:59.999') : Infinity;
    if ((from && Number.isNaN(fromTime)) || (to && Number.isNaN(toTime)) || fromTime>toTime) return fail(res,400,'Choose a valid date range.');
    const readings=(user.readings || []).filter(r=>(!zoneId || r.zoneId===zoneId) && Date.parse(r.recordedAt)>=fromTime && Date.parse(r.recordedAt)<=toTime).sort((a,b)=>b.recordedAt.localeCompare(a.recordedAt));
    const zoneMap=new Map((user.zones || []).map(z=>[z.id,z.name]));
    return json(res,200,{readings:readings.map(r=>({...r,zoneName:zoneMap.get(r.zoneId)||'Removed block'})),total:readings.reduce((sum,r)=>sum+Number(r.amount||0),0),count:readings.length});
  }
  if (req.method === 'GET' && url.pathname === '/api/zones') {
    const zones=(user.zones || []).map(z=>({...z,deviation:Number(((z.current-z.baseline)/z.baseline*100).toFixed(1))}));
    return json(res,200,{zones});
  }
  if (req.method === 'GET' && url.pathname === '/api/reports') {
    return json(res, 200, { reports:db.reports.filter(r => r.userId === user.id).map(({ userId, ...r }) => r) });
  }
  if (req.method === 'POST' && url.pathname === '/api/reports') {
    const body = await readBody(req), isTicket=body.ticket===true;
    const reporter={name:String(body.reporter?.name||'').trim().slice(0,80),email:String(body.reporter?.email||'').trim().toLowerCase().slice(0,254),phone:String(body.reporter?.phone||'').trim().slice(0,40)};
    const assignee={name:String(body.assignee?.name||'').trim().slice(0,80),email:String(body.assignee?.email||'').trim().toLowerCase().slice(0,254),phone:String(body.assignee?.phone||'').trim().slice(0,40)};
    const method=body.notificationMethod;
    if(isTicket && (!reporter.name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(reporter.email) || !assignee.name || !['email','sms'].includes(method) || (method==='email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(assignee.email)) || (method==='sms' && assignee.phone.replace(/\D/g,'').length<7))) return fail(res,400,'Enter valid reporter details and the concerned person’s contact for the selected notification method.');
    const report = { id:crypto.randomUUID(), userId:user.id, zone:String(body.zone || '').slice(0,100), type:String(body.type || '').slice(0,100), location:String(body.location || '').trim().slice(0,240), notes:String(body.notes || '').trim().slice(0,1000), severity:['Low','Medium','High'].includes(body.severity) ? body.severity : 'Medium', status:isTicket?'Assigned':'Reported', createdAt:new Date().toISOString() };
    if (!report.zone || !report.type || !report.location) return fail(res, 400, 'Zone, issue type, and location are required.');
    if(isTicket){report.ticket=true;report.sourceAlertId=String(body.sourceAlertId||'').slice(0,100);report.reporter=reporter;report.assignee=assignee;report.notificationMethod=method;report.notificationState='Draft ready';}
    db.reports.unshift(report); await saveDb();
    const { userId, ...publicReport } = report; return json(res, 201, { report:publicReport });
  }
  const reportStatusMatch=url.pathname.match(/^\/api\/reports\/([a-f0-9-]+)$/i);
  if(req.method==='PATCH' && reportStatusMatch){
    const body=await readBody(req), report=db.reports.find(r=>r.id===reportStatusMatch[1] && r.userId===user.id);
    if(!report)return fail(res,404,'Report not found.');
    if(!['Assigned','In Progress','Resolved'].includes(body.status))return fail(res,400,'Choose a valid repair status.');
    report.status=body.status;report.updatedAt=new Date().toISOString();if(body.status==='Resolved')report.resolvedAt=report.updatedAt;else delete report.resolvedAt;
    await saveDb();const {userId,...publicReport}=report;return json(res,200,{report:publicReport});
  }
  if (req.method === 'PATCH' && url.pathname === '/api/profile') {
    const body = await readBody(req), name = String(body.name || '').trim(), role = String(body.role || user.role);
    const email = String(body.email || user.email).trim().toLowerCase();
    if (name.length < 3 || name.length > 80 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return fail(res, 400, 'Enter a valid name and email.');
    if (db.users.some(u => u.id !== user.id && u.email === email)) return fail(res, 409, 'That email is already in use.');
    user.name=name; user.email=email; user.role=['Student / Reporter','Facility Administrator'].includes(role) ? role : user.role;
    await saveDb(); return json(res, 200, { user:publicUser(user) });
  }
  if (req.method === 'GET' && url.pathname === '/api/settings') return json(res, 200, { thresholds:user.thresholds || defaultThresholds(), notifications:user.notifications || defaultNotifications() });
  if (req.method === 'PUT' && url.pathname === '/api/settings') {
    const b = await readBody(req), warning=Number(b.warning), critical=Number(b.critical), overflow=Number(b.overflow);
    if (![warning,critical,overflow].every(Number.isInteger) || warning < 5 || warning > 40 || critical <= warning || critical > 70 || overflow < 70 || overflow > 100) return fail(res, 400, 'Thresholds are invalid: critical must exceed warning.');
    user.thresholds={warning,critical,overflow}; if (b.notifications) user.notifications={inApp:b.notifications.inApp!==false,email:!!b.notifications.email,sms:!!b.notifications.sms}; await saveDb(); return json(res, 200, { thresholds:user.thresholds, notifications:user.notifications });
  }
  return fail(res, 404, 'API route not found.');
}

async function serve(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      const handled = await api(req,res,url); if (handled !== false) return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res,405,'Method not allowed.');
    const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = path.resolve(ROOT, '.' + pathname);
    if (!file.startsWith(ROOT + path.sep) || file.startsWith(DATA_DIR + path.sep)) return fail(res,403,'Forbidden.');
    const relative = path.relative(ROOT, file).replace(/\\/g, '/');
    if (!['index.html','dashboard.html'].includes(relative) && !relative.startsWith('assets/')) return fail(res,404,'File not found.');
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) return fail(res,404,'File not found.');
    res.writeHead(200,{ 'Content-Type':MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'X-Content-Type-Options':'nosniff', 'Cache-Control':'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fsSync.createReadStream(file).pipe(res);
  } catch (error) { console.error('Request failed:',error); fail(res,error.status || 500,error.status ? error.message : 'Server error.'); }
}

async function handler(req, res) {
  await loadDb();
  return serve(req, res);
}

if (require.main === module) {
  loadDb().then(() => http.createServer(serve).listen(PORT, HOST, () => {
    console.log(`Smart Water Guardian running at http://${HOST}:${PORT}`);
    console.log('Demo login: demo@gniot.net.in / Water@1234');
  })).catch(error => { console.error('Could not start:',error); process.exit(1); });
}

module.exports = handler;
module.exports.serve = serve;
module.exports.loadDb = loadDb;

