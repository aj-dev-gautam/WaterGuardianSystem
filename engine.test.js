'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const viewRoot = { innerHTML:'', querySelector:()=>null, querySelectorAll:()=>[] };
const titleNode = { textContent:'' };
const nodes = { '#view-root':viewRoot, '#page-title':titleNode, '#alert-count':{textContent:''}, '#main-content':{scrollTop:0} };
const document = { readyState:'loading', addEventListener:()=>{}, querySelector:selector=>nodes[selector] || null, querySelectorAll:()=>[] };
const context = { document, fetch:()=>Promise.resolve({ok:true,json:()=>Promise.resolve({reports:[]})}), SVG:{icon:()=>''}, Store:{get:()=>({name:'Test User',email:'test@example.com',role:'Facility Administrator'})}, location:{hash:''}, history:{replaceState:()=>{}} };
context.window = context;
vm.runInNewContext(fs.readFileSync(require.resolve('./assets/js/engine.js'),'utf8'),context);
vm.runInNewContext(fs.readFileSync(require.resolve('./assets/js/app.js'),'utf8'),context);

 test('simulation supports zone, KPI, analytics and anomaly data', () => {
  const Engine = context.Engine;
  const summary = Engine.summary();
  assert.equal(summary.zoneCount,6);
  assert.equal(summary.criticalCount,1);
  assert.equal(summary.warningCount,1);
  assert.equal(summary.sensorCount,25);
  assert.equal(summary.conservationScore,76);
  assert.equal(summary.waterSavedMonthly,25000);
  assert.equal(Engine.zones().find(z=>z.id==='hostel-a').deviation,56.3);
  assert.equal(Engine.weeklySeries().length,7);
  assert.equal(Engine.scoreBreakdown().length,4);
  assert.ok(Engine.anomalies().some(a=>a.type==='leak' && a.zone==='Hostel A'));
  assert.equal(Engine.reuse().reused,400);
  assert.equal(Engine.monthlySaving(),25000);
  Engine.THRESHOLDS.warning=10;
  assert.ok(Engine.anomalies().some(a=>a.type==='irrigation' && a.zone==='Gardens & Sports'));
  Engine.THRESHOLDS.warning=22;
  assert.equal(Engine.zones().find(z=>z.id==='canteen').status,'normal');
});

test('dashboard routes render all seven feature views', () => {
  for (const [route,title] of Object.entries({dashboard:'Dashboard',onboarding:'Set up monitoring',entries:'Water entries',history:'Usage history',zones:'Water Zones',analytics:'Analytics',anomalies:'Wastage Alerts',report:'Report Issue',ticket:'Create repair ticket',reuse:'Reuse & Savings',settings:'Settings'})) {
    viewRoot.innerHTML='';
    context.App.go(route,true);
    assert.equal(titleNode.textContent,title,route+' page heading');
    assert.ok(viewRoot.innerHTML.length>100,route+' content');
    if(route==='settings'){assert.match(viewRoot.innerHTML,/data-reset-account/);assert.match(viewRoot.innerHTML,/data-settings-signout/);assert.match(viewRoot.innerHTML,/Type RESET to confirm/);}
  }
});


test('new account dashboard uses only that account’s blocks and entered readings', () => {
  const Engine=context.Engine, App=context.App;
  App.setup={complete:false,zones:[],thresholds:{warning:15,critical:30,overflow:95},notifications:{inApp:true,email:false,sms:false}};
  Engine.setAccount({isDemo:false,zones:[],readings:[],thresholds:App.setup.thresholds});
  App.go('onboarding',true);
  assert.match(viewRoot.innerHTML,/Set up your water monitoring/);
  assert.doesNotMatch(viewRoot.innerHTML,/value="hostel-a"/);
  assert.doesNotMatch(viewRoot.innerHTML,/500 L|620 L/);
  assert.equal(Engine.summary().zoneCount,0);

  const zone={id:'north-hostel',name:'North Hostel',category:'Hostel',baseline:500,current:620,tankLevel:52,sensors:0};
  const reading={id:'reading-1',zoneId:zone.id,amount:620,recordedAt:'2026-10-30T05:00:00.000Z',note:'Meter'};
  App.setup={complete:true,zones:[zone],thresholds:{warning:12,critical:28,overflow:92},notifications:{inApp:true,email:true,sms:false}};
  Engine.setAccount({isDemo:false,zones:[zone],readings:[reading],thresholds:App.setup.thresholds});
  assert.equal(Engine.summary().zoneCount,1);
  assert.equal(Engine.summary().currentTotal,620);
  assert.equal(Engine.summary().readingCount,1);
  assert.equal(Engine.zones()[0].status,'warning');
  assert.equal(Engine.weeklySeries().length,7);
  assert.equal(Engine.weeklySeries().reduce((sum,day)=>sum+day.value,0),620);

  App.go('entries',true);
  assert.match(viewRoot.innerHTML,/North Hostel/);
  assert.match(viewRoot.innerHTML,/Save water entry/);
  App.go('history',true);
  assert.match(viewRoot.innerHTML,/history-from/);
  assert.match(viewRoot.innerHTML,/North Hostel/);
  App.go('reuse',true);
  assert.match(viewRoot.innerHTML,/No reuse records yet/);
});
