// Production release candidate. Dry-run is the default; live requires explicit gates.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {planHistoryCatchUp} from './history-catchup.mjs';

const REPO='ucom5541-debug/farm-price-app';
const SERVICE='srv-dajd485g1s2s73a9r850';
const BASE='https://farm-price-app.onrender.com';
const API='https://api.render.com/v1/services/'+SERVICE;
const HISTORY='server/price-history.json';
const DRY_BASE='8f5adc5114df0ca9a5f5a547d435a4f3871289d7';
const CROPS=['shallot','kale','pakchoi','chili','coriander','cucumber','longbean','celery','morningglory','cabbage'];
const MARKETS=new Set(['ตลาดศรีเมือง ราชบุรี','ตลาดสี่มุมเมือง']);
const ALLOWED=new Set([HISTORY,'server/history-catchup.mjs','server/history-catchup.test.mjs','server/production-release.mjs','.github/workflows/production-auto-release.yml']);
const MODE=process.env.RELEASE_MODE||'dry-run';
const dir=path.join(process.env.RUNNER_TEMP||'.','production-release-backup');
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:32*1024*1024});
const hash=s=>createHash('sha256').update(s).digest('hex');
const validSha=s=>typeof s==='string'&&/^[0-9a-f]{40}$/.test(s);
const day=t=>{
  const p=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(t));
  const v=Object.fromEntries(p.map(x=>[x.type,x.value]));
  return v.year+'-'+v.month+'-'+v.day;
};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function requireLive(){
  assert.equal(MODE,'live','Live mode required');
  assert.equal(process.env.GITHUB_REPOSITORY,REPO);
  assert.equal(process.env.GITHUB_REF,'refs/heads/main');
  assert.ok(['workflow_run','workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME),'Unexpected release event');
  assert.equal(process.env.ENABLE_RELEASE,'enabled','Release switch is disabled');
  assert.ok(process.env.RENDER_KEY,'Missing configured Render credential');
}
async function render(endpoint='',method='GET',body){
  requireLive();
  const options={method,redirect:'error',headers:{Authorization:'Bearer '+process.env.RENDER_KEY,Accept:'application/json','Content-Type':'application/json'},signal:AbortSignal.timeout(30000)};
  if(body)options.body=JSON.stringify(body);
  const response=await fetch(API+endpoint,options);
  assert.ok(response.ok,'Render '+method+' failed: HTTP '+response.status);
  return response.json();
}
async function liveState(){
  const service=await render();
  assert.equal(service.id,SERVICE);
  assert.equal(service.name,'farm-price-app');
  assert.equal(service.branch,'main');
  assert.equal(service.repo,'https://github.com/'+REPO);
  assert.equal(service.autoDeploy,'no');
  const list=await render('/deploys?limit=10');
  assert.ok(Array.isArray(list)&&list.length,'No Render deploy history');
  const latest=list[0].deploy;
  assert.equal(latest.status,'live','Newest deployment is not live; manual review required');
  assert.ok(validSha(latest.commit?.id),'Missing live commit SHA');
  return {sha:latest.commit.id,id:latest.id};
}
function source(sha){assert.ok(validSha(sha));return git('show',sha+':'+HISTORY);}
function currentMain(){
  const sha=git('ls-remote','origin','refs/heads/main').trim().split(/\s+/)[0];
  assert.ok(validSha(sha));return sha;
}
function validate(base,target){
  assert.ok(validSha(base)&&validSha(target));
  git('merge-base','--is-ancestor',base,target);
  const diff=git('diff','--name-only',base,target).trim().split(/\r?\n/).filter(Boolean);
  assert.ok(diff.every(f=>ALLOWED.has(f)),'Non-history application changes require review: '+diff.join(','));
  const rawOld=source(base),rawNext=source(target),old=JSON.parse(rawOld),next=JSON.parse(rawNext);
  const report=planHistoryCatchUp(old,next,{asOf:day(Date.now())});
  assert.deepEqual(report.candidate,next);
  for(const r of next.slice(old.length)){
    const names=new Set();
    for(const m of r.markets){
      assert.ok(MARKETS.has(m.market)&&!names.has(m.market),'Unexpected or duplicate market');
      names.add(m.market);
      assert.equal(m.unit,'บาท/กก.');
      assert.ok([m.min,m.max,m.mid].every(x=>typeof x==='number'&&Number.isFinite(x)&&x>0)&&m.min<=m.mid&&m.mid<=m.max,'Invalid price range');
      assert.equal(m.quality?.status,'valid');
      assert.ok(['current','unknown_timestamp'].includes(m.freshness?.status),'Ineligible recorded freshness');
    }
  }
  const {candidate,...summary}=report;
  return {rawOld,rawNext,old,next,summary,diff};
}
async function verifyApi(history){
  const latest=history.at(-1).date;
  assert.ok(latest);
  const check=async crop=>{
    const response=await fetch(BASE+'/api/history?crop='+crop,{headers:{'Cache-Control':'no-cache'},signal:AbortSignal.timeout(30000)});
    assert.equal(response.status,200,crop+' HTTP');
    const result=await response.json();
    assert.equal(result.status,'ok',crop+' status');
    const rows=result.data;
    assert.ok(Array.isArray(rows)&&rows.length,crop+' empty');
    const expected=[...new Set(history.filter(r=>r.crop===crop).map(r=>day(r.timestamp)))].sort();
    const dates=rows.map(r=>{assert.equal(r.crop,crop);const d=day(r.timestamp);if('date' in r)assert.equal(r.date,d);return d;});
    assert.equal(result.count,rows.length);
    assert.deepEqual([...dates].sort(),expected,crop+' date set mismatch');
    assert.equal(dates.at(-1),latest,crop+' latest mismatch');
    const row=rows.at(-1),original=history.find(r=>r.crop===crop&&r.date===latest);
    assert.ok(original&&Array.isArray(row.markets)&&row.markets.length);
    const observed=new Map(original.markets.map(m=>[m.market,m]));
    const seen=new Set();
    for(const m of row.markets){assert.ok(observed.has(m.market)&&!seen.has(m.market));seen.add(m.market);for(const k of ['min','max','mid','unit'])assert.equal(m[k],observed.get(m.market)[k],crop+' price mismatch '+k);}
    assert.equal(row.sourceCount,seen.size);
    assert.equal(seen.size,observed.size,crop+' missing market');
    return crop+' '+rows.length+' days';
  };
  for(let attempt=1;attempt<=5;attempt++){
    try{
      const root=await fetch(BASE+'/',{signal:AbortSignal.timeout(30000)});
      assert.equal(root.status,200);assert.equal((await root.json()).status,'ok');
      const reports=await Promise.all(CROPS.map(check));
      console.log('PASS Production API 10/10:',latest,reports.join('; '));return;
    }catch(e){console.log('API attempt',attempt,e.message);if(attempt===5)throw e;await sleep(8000);}
  }
}
async function plan(){
  assert.ok(['dry-run','live'].includes(MODE));
  assert.equal(process.env.GITHUB_REPOSITORY,REPO);
  if(MODE==='live')requireLive();
  else assert.equal(process.env.GITHUB_REF,'refs/heads/test/production-release-final-82-9-20');
  git('fetch','--no-tags','origin','refs/heads/main:refs/remotes/origin/main');
  const upstream=git('rev-parse','refs/remotes/origin/main').trim();
  const target=git('rev-parse','HEAD').trim();
  assert.equal(target,process.env.GITHUB_SHA,'Checkout must match event commit');
  if(MODE==='live')assert.equal(target,upstream,'main advanced after event; retry fresh run');
  else git('merge-base','--is-ancestor',upstream,target);
  const baseline=MODE==='live'?await liveState():{sha:DRY_BASE,id:'dry-run-only'};
  const result=validate(baseline.sha,target);
  await verifyApi(result.old);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'previous-price-history.json'),result.rawOld);
  fs.writeFileSync(path.join(dir,'candidate-price-history.json'),result.rawNext);
  const manifest={mode:MODE,baseline:baseline.sha,previousDeploy:baseline.id,target,oldHash:hash(result.rawOld),newHash:hash(result.rawNext),...result.summary,files:result.diff};
  fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  console.log(JSON.stringify(manifest));
  fs.appendFileSync(process.env.GITHUB_OUTPUT,'changed='+String(result.summary.appended>0)+'\n');
}
async function publish(){
  requireLive();
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
  assert.equal(manifest.mode,'live');
  assert.equal(manifest.status,'ready');
  assert.equal(manifest.target,process.env.GITHUB_SHA,'Manifest must match event commit');
  assert.equal(currentMain(),manifest.target,'main moved after approval; retry a fresh run');
  const state=await liveState();
  assert.equal(state.sha,manifest.baseline);assert.equal(state.id,manifest.previousDeploy);
  const validated=validate(manifest.baseline,manifest.target);
  assert.equal(hash(validated.rawOld),manifest.oldHash);
  assert.equal(hash(validated.rawNext),manifest.newHash);
  for(const [name,expected] of [['previous-price-history.json',manifest.oldHash],['candidate-price-history.json',manifest.newHash]])assert.equal(hash(fs.readFileSync(path.join(dir,name))),expected,'Backup bytes changed');
  assert.ok(validated.summary.appended>0);
  assert.equal(currentMain(),manifest.target);
  const created=await render('/deploys','POST',{commitId:manifest.target,clearCache:'do_not_clear'});
  assert.ok(typeof created.id==='string'&&/^dep-[a-z0-9]+$/.test(created.id),'Missing deploy ID');
  console.log('Triggered exact commit',manifest.target,'deploy',created.id);
  for(let i=0;i<90;i++){
    const deploy=await render('/deploys/'+created.id);
    if(deploy.status==='live'){
      assert.equal(deploy.commit?.id,manifest.target);
      assert.equal((await liveState()).sha,manifest.target);
      await verifyApi(validated.next);
      console.log('PASS release',manifest.target,validated.summary.total);return;
    }
    assert.ok(['created','queued','build_in_progress','pre_deploy_in_progress','update_in_progress'].includes(deploy.status),'Deployment stopped: '+deploy.status);
    await sleep(10000);
  }
  throw Error('Deployment verification timed out; check Render, do not blindly redeploy');
}
const command=process.argv[2];
if(command==='plan')await plan();
else if(command==='publish')await publish();
else throw Error('Expected plan or publish');
