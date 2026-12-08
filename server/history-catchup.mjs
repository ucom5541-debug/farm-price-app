// Read-only catch-up planner. No network, Git writes, or deployment.
export function planHistoryCatchUp(baseline, upstream, {asOf, maxDays=31}={}) {
  const crops=new Set(['shallot','kale','pakchoi','chili','coriander','cucumber','longbean','celery','morningglory','cabbage']);
  const fail=(ok,msg)=>{if(!ok)throw new Error(msg);};
  const dayMs=86400000;
  const dateMs=d=>{
    fail(typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d),'Invalid calendar date');
    const t=Date.parse(d+'T00:00:00Z');
    fail(Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===d,'Invalid calendar date');
    return t;
  };
  const bangkokDay=t=>{
    fail(typeof t==='string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(t) && Number.isFinite(Date.parse(t)),'Invalid timestamp');
    const p=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(t));
    const v=Object.fromEntries(p.map(x=>[x.type,x.value]));
    return `${v.year}-${v.month}-${v.day}`;
  };
  const end=dateMs(asOf);
  fail(Number.isInteger(maxDays)&&maxDays>=1&&maxDays<=31,'Invalid batch limit');
  fail(Array.isArray(baseline)&&baseline.length>0&&Array.isArray(upstream),'History must be nonempty baseline and array upstream');
  fail(upstream.length>=baseline.length,'Upstream truncated');
  const ids=new Set();
  for(let i=0;i<baseline.length;i++){
    const row=baseline[i];
    fail(row&&typeof row==='object'&&!Array.isArray(row),'Invalid baseline record');
    fail(JSON.stringify(row)===JSON.stringify(upstream[i]),'Existing history changed at '+i);
    if(row.schemaVersion===3 || row.eventId!=null){
      fail(typeof row.eventId==='string'&&row.eventId.trim()&&!ids.has(row.eventId),'Invalid or duplicate baseline event ID');
      ids.add(row.eventId);
    }
  }
  const start=dateMs(baseline.at(-1).date);
  fail(start<=end,'Baseline is after cutoff');
  const tail=baseline.slice(-10);
  fail(tail.length===10 && tail.every(r=>r.date===baseline.at(-1).date && r.schemaVersion===3 && r.recordType==='market_append' && crops.has(r.crop)) && new Set(tail.map(r=>r.crop)).size===10,'Baseline must end on complete daily batch');
  const added=upstream.slice(baseline.length);
  fail(added.length<=maxDays*10,'Catch-up exceeds batch limit');
  const groups=new Map(), gaps=[];
  let previous=start;
  for(const row of added){
    fail(row&&typeof row==='object'&&row.schemaVersion===3&&row.recordType==='market_append','Invalid new record format');
    const t=dateMs(row.date);
    fail(t>start&&t<=end&&t>=previous,'Unexpected or out-of-order date');
    fail(crops.has(row.crop)&&typeof row.name==='string'&&row.name.trim(),'Invalid crop or name');
    fail(typeof row.eventId==='string'&&row.eventId.trim()&&!ids.has(row.eventId),'Duplicate or missing event ID');
    ids.add(row.eventId);
    fail(bangkokDay(row.timestamp)===row.date,'Timestamp and date disagree');
    fail(Array.isArray(row.markets)&&row.markets.length>0&&row.markets.every(m=>m&&typeof m==='object'&&!Array.isArray(m)),'Missing market observations');
    if(t>previous+dayMs)gaps.push({from:new Date(previous+dayMs).toISOString().slice(0,10),to:new Date(t-dayMs).toISOString().slice(0,10),days:(t-previous)/dayMs-1});
    previous=t;
    if(!groups.has(row.date))groups.set(row.date,new Set());
    const seen=groups.get(row.date);
    fail(!seen.has(row.crop),'Duplicate crop in daily batch');
    seen.add(row.crop);
  }
  for(const [date,seen] of groups)fail(seen.size===crops.size,'Incomplete daily batch: '+date);
  return {status:added.length?'ready':'no_changes',candidate:upstream.slice(),previous:baseline.length,total:upstream.length,appended:added.length,dates:[...groups.keys()],gaps};
}
