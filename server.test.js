'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(__dirname, '.test-data-'));
process.env.WATER_GUARDIAN_DATA_DIR = dataDir;
const handler = require('./server');
const { loadDb } = handler;

class MockResponse extends Writable {
  constructor() { super(); this.headers = {}; this.chunks = []; this.statusCode = 200; }
  _write(chunk, encoding, done) { this.chunks.push(Buffer.from(chunk)); done(); }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  writeHead(status, headers = {}) { this.statusCode = status; for (const [k,v] of Object.entries(headers)) this.setHeader(k,v); }
  body() { return Buffer.concat(this.chunks).toString('utf8'); }
}

async function request(method, url, { body, cookie } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost', ...(cookie ? { cookie } : {}) };
  const res = new MockResponse();
  const finished = new Promise(resolve => res.once('finish', resolve));
  await handler(req, res);
  if (!res.writableFinished) await finished;
  let json;
  try { json = JSON.parse(res.body()); } catch {}
  return { status: res.statusCode, headers: res.headers, body: res.body(), json };
}

test('API authentication, dashboard data, reports, profile, settings, logout and static safety', async t => {
  await loadDb();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  assert.equal((await request('GET','/api/health')).json.ok, true);
  const homepage = await request('GET','/'); assert.equal(homepage.status, 200, homepage.body);
  assert.equal((await request('GET','/api/zones')).status, 401);
  assert.equal((await request('GET','/api/not-a-route')).status, 401);
  assert.equal((await request('POST','/api/auth/login',{body:{email:'demo@gniot.net.in',password:'wrongpass'}})).status, 401);

  let res = await request('POST','/api/auth/login',{body:{email:' DEMO@gniot.net.in ',password:'Water@1234'}});
  assert.equal(res.status, 200);
  assert.equal(res.json.user.email, 'demo@gniot.net.in');
  const adminCookie = res.headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET','/api/auth/session',{cookie:adminCookie})).json.user.role, 'Facility Administrator');

  res = await request('GET','/api/zones',{cookie:adminCookie});
  assert.equal(res.status,200);
  assert.equal(res.json.zones.length,6);
  assert.equal(res.json.zones.find(z=>z.id==='hostel-a').deviation,56.3);
  assert.deepEqual((await request('GET','/api/settings',{cookie:adminCookie})).json.thresholds,{warning:15,critical:30,overflow:95});
  assert.equal((await request('POST','/api/account/reset',{cookie:adminCookie,body:{scope:'all',confirmation:'RESET'}})).status,403,'shared demo account is protected');
  assert.equal((await request('POST','/api/account/reset',{body:{scope:'all',confirmation:'RESET'}})).status,401,'reset requires authentication');
  assert.equal((await request('PUT','/api/settings',{cookie:adminCookie,body:{warning:35,critical:30,overflow:95}})).status,400);
  assert.deepEqual((await request('PUT','/api/settings',{cookie:adminCookie,body:{warning:16,critical:32,overflow:94}})).json.thresholds,{warning:16,critical:32,overflow:94});

  assert.equal((await request('POST','/api/reports',{cookie:adminCookie,body:{}})).status,400);
  res = await request('POST','/api/reports',{cookie:adminCookie,body:{zone:'Hostel A',type:'Leak',location:'Block A ground floor',notes:'Test issue',severity:'High'}});
  assert.equal(res.status,201);
  assert.equal(res.json.report.status,'Reported');
  const adminReportId = res.json.report.id;
  assert.equal((await request('GET','/api/reports',{cookie:adminCookie})).json.reports[0].id,adminReportId);

  assert.equal((await request('PATCH','/api/profile',{cookie:adminCookie,body:{name:'x',email:'bad'}})).status,400);
  res = await request('PATCH','/api/profile',{cookie:adminCookie,body:{name:'Test Administrator',email:'demo@gniot.net.in',role:'Facility Administrator'}});
  assert.equal(res.status,200);
  assert.equal(res.json.user.name,'Test Administrator');

  assert.equal((await request('POST','/api/auth/logout',{cookie:adminCookie})).status,200);
  assert.equal((await request('GET','/api/auth/session',{cookie:adminCookie})).status,401);
  assert.equal((await request('GET','/api/reports',{cookie:adminCookie})).status,401);

  res = await request('POST','/api/auth/signup',{body:{name:'Test Reporter',email:'reporter@example.com',password:'Test@12345',role:'Student / Reporter'}});
  assert.equal(res.status,201);
  const reporterCookie = res.headers['set-cookie'].split(';')[0];
  assert.equal((await request('POST','/api/auth/signup',{body:{name:'Again',email:'REPORTER@example.com',password:'Test@12345'}})).status,409);
  assert.equal((await request('GET','/api/reports',{cookie:reporterCookie})).json.reports.length,0);
  res = await request('POST','/api/reports',{cookie:reporterCookie,body:{zone:'Canteen',type:'Overflow',location:'North entrance'}});
  assert.equal(res.status,201);
  assert.equal((await request('GET','/api/reports',{cookie:reporterCookie})).json.reports.length,1);
  assert.equal((await request('POST','/api/reports',{cookie:reporterCookie,body:{ticket:true,zone:'Canteen',type:'Leak',location:'Tap 2',reporter:{name:'A Reporter',email:'bad'},assignee:{name:'Mechanic',email:'m@example.com'},notificationMethod:'email'}})).status,400);
  res=await request('POST','/api/reports',{cookie:reporterCookie,body:{ticket:true,sourceAlertId:'alert-1',zone:'Canteen',type:'Leak',location:'Tap 2',notes:'Constant flow',severity:'High',reporter:{name:'A Reporter',email:'reporter@example.com',phone:'1234567890'},assignee:{name:'Mechanic',email:'mechanic@example.com',phone:'9876543210'},notificationMethod:'email'}});
  assert.equal(res.status,201);assert.equal(res.json.report.status,'Assigned');assert.equal(res.json.report.notificationState,'Draft ready');assert.equal(res.json.report.reporter.email,'reporter@example.com');
  const ticketId=res.json.report.id;
  const other=await request('POST','/api/auth/signup',{body:{name:'Other User',email:'ticket-other@example.com',password:'Secure@Test123'}});const otherCookie=other.headers['set-cookie'].split(';')[0];
  assert.equal((await request('PATCH','/api/reports/'+ticketId,{cookie:otherCookie,body:{status:'Resolved'}})).status,404,'tickets stay private to their owner');
  assert.equal((await request('PATCH','/api/reports/'+ticketId,{cookie:reporterCookie,body:{status:'Bogus'}})).status,400);
  res=await request('PATCH','/api/reports/'+ticketId,{cookie:reporterCookie,body:{status:'In Progress'}});assert.equal(res.status,200);assert.equal(res.json.report.status,'In Progress');
  res=await request('PATCH','/api/reports/'+ticketId,{cookie:reporterCookie,body:{status:'Resolved'}});assert.equal(res.status,200);assert.ok(res.json.report.resolvedAt);
  assert.equal((await request('GET','/api/reports',{cookie:reporterCookie})).json.reports.length,2);
  assert.equal((await request('GET','/api/reports',{cookie:adminCookie})).status,401);

  assert.notEqual((await request('GET','/%2e%2e/data/store.json')).status,200);
  assert.equal((await request('POST','/api/auth/logout',{cookie:reporterCookie})).status,200);
  assert.equal((await request('GET','/api/auth/session',{cookie:reporterCookie})).status,401);
});


test('new accounts begin empty, configure their own blocks and retain private usage history', async t => {
  await loadDb();
  t.after(() => fs.rmSync(dataDir, { recursive:true, force:true }));

  let result=await request('POST','/api/auth/signup',{body:{name:'Water Monitor',email:'monitor@example.com',password:'Secure@Test123',role:'Facility Administrator'}});
  assert.equal(result.status,201);
  assert.equal(result.json.user.setupComplete,false);
  const ownerCookie=result.headers['set-cookie'].split(';')[0];

  result=await request('GET','/api/setup',{cookie:ownerCookie});
  assert.equal(result.json.complete,false);
  assert.equal(result.json.zones.length,0);
  assert.equal((await request('GET','/api/zones',{cookie:ownerCookie})).json.zones.length,0);
  assert.equal((await request('GET','/api/readings',{cookie:ownerCookie})).json.readings.length,0);
  assert.equal((await request('PUT','/api/setup',{cookie:ownerCookie,body:{zones:[]}})).status,400);

  result=await request('PUT','/api/setup',{cookie:ownerCookie,body:{
    zones:[
      {name:'North Hostel',category:'Hostel',baseline:500,current:400,tankLevel:52},
      {name:'Science Block',category:'Academic',baseline:900,current:0,tankLevel:''}
    ],
    recordedAt:'2026-10-29',
    thresholds:{warning:12,critical:28,overflow:92},
    notifications:{inApp:true,email:true,sms:false}
  }});
  assert.equal(result.status,200,result.body);
  assert.equal(result.json.complete,true);
  assert.equal(result.json.zones.length,2);
  assert.deepEqual(result.json.thresholds,{warning:12,critical:28,overflow:92});
  assert.deepEqual(result.json.notifications,{inApp:true,email:true,sms:false});
  assert.equal((await request('GET','/api/readings',{cookie:ownerCookie})).json.readings.length,2);

  const zoneId=result.json.zones[0].id;
  result=await request('POST','/api/readings',{cookie:ownerCookie,body:{zoneId,amount:620,recordedAt:'2026-10-30T05:00:00.000Z',note:'Meter reading'}});
  assert.equal(result.status,201,result.body);
  result=await request('GET','/api/usage/history?from=2026-10-30&to=2026-10-30&zoneId='+zoneId,{cookie:ownerCookie});
  assert.equal(result.status,200,result.body);
  assert.equal(result.json.count,1);
  assert.equal(result.json.total,620);
  assert.equal(result.json.readings[0].zoneName,'North Hostel');

  // Each request reloads the store from disk in this harness, so this also
  // verifies the login session and account readings survive a cold reload.
  assert.equal((await request('GET','/api/auth/session',{cookie:ownerCookie})).status,200);
  assert.equal((await request('GET','/api/settings',{cookie:ownerCookie})).json.notifications.email,true);

  const other=await request('POST','/api/auth/signup',{body:{name:'Other Monitor',email:'other@example.com',password:'Secure@Test123'}});
  const otherCookie=other.headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET','/api/setup',{cookie:otherCookie})).json.zones.length,0);
  assert.equal((await request('GET','/api/readings',{cookie:otherCookie})).json.readings.length,0);
  assert.equal((await request('GET','/api/usage/history',{cookie:otherCookie})).json.count,0);
  assert.equal((await request('GET','/api/zones',{cookie:ownerCookie})).json.zones.length,2);

  const ownReport=await request('POST','/api/reports',{cookie:ownerCookie,body:{zone:'North Hostel',type:'Leak',location:'Room 10'}});
  assert.equal(ownReport.status,201);
  const otherReport=await request('POST','/api/reports',{cookie:otherCookie,body:{zone:'Other',type:'Leak',location:'Room 1'}});
  assert.equal(otherReport.status,201);
  result=await request('POST','/api/account/reset',{cookie:ownerCookie,body:{scope:'usage',confirmation:'no'}});
  assert.equal(result.status,400,'reset requires exact confirmation');
  result=await request('POST','/api/account/reset',{cookie:ownerCookie,body:{scope:'usage',confirmation:'RESET'}});
  assert.equal(result.status,200,result.body);
  assert.equal(result.json.complete,true);
  assert.equal(result.json.removedReports,1);
  assert.equal((await request('GET','/api/readings',{cookie:ownerCookie})).json.readings.length,0);
  assert.equal((await request('GET','/api/reports',{cookie:ownerCookie})).json.reports.length,0);
  assert.equal((await request('GET','/api/zones',{cookie:ownerCookie})).json.zones[0].current,500);
  assert.equal((await request('GET','/api/reports',{cookie:otherCookie})).json.reports.length,1,'reset preserves other accounts reports');
  result=await request('POST','/api/account/reset',{cookie:ownerCookie,body:{scope:'all',confirmation:'RESET'}});
  assert.equal(result.status,200);
  assert.equal(result.json.complete,false);
  assert.equal((await request('GET','/api/setup',{cookie:ownerCookie})).json.zones.length,0);
  assert.deepEqual((await request('GET','/api/settings',{cookie:ownerCookie})).json.thresholds,{warning:15,critical:30,overflow:95});
  assert.equal((await request('GET','/api/auth/session',{cookie:ownerCookie})).status,200,'reset keeps account signed in');
  assert.equal((await request('POST','/api/account/reset',{cookie:otherCookie,body:{scope:'all',confirmation:'RESET'}})).status,200);  const demo=await request('POST','/api/auth/login',{body:{email:'demo@gniot.net.in',password:'Water@1234'}});
  const demoCookie=demo.headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET','/api/zones',{cookie:demoCookie})).json.zones.length,6);
});
