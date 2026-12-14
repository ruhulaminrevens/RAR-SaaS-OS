// S002 isolated demonstration, not an application ledger. Amounts integer minor units; synthetic test data only.
function runSpike(){
  const results=[];
  const check=(name,fn)=>{try{if(fn()!==true)throw Error("assertion");results.push({name,status:"PASS"})}catch(e){results.push({name,status:"FAIL",reason:String(e)})}};
  const expectError=(fn,msg)=>{try{fn();return false}catch(e){return e.message===msg}};
  const scope={tenant:"T1",company:"C1"}, other={tenant:"T2",company:"C2"};
  function ledger(){
    const accounts=new Map(),stock=new Map(),events=new Map(),closed=new Set();
    const key=(s)=>JSON.stringify([s.tenant,s.company]);
    function post(actor,command){
      if(key(actor)!==key(command.scope))throw Error("SCOPE");
      if(!command.source||!Array.isArray(command.lines)||command.lines.length<2)throw Error("INVALID");
      const k=key(actor),event=JSON.stringify([k,command.source]),fingerprint=JSON.stringify(command);
      if(events.has(event)){if(events.get(event)!==fingerprint)throw Error("IDEMPOTENCY");return "duplicate"}
      if(closed.has(k))throw Error("CLOSED");
      let sum=0n;const next=new Map(accounts);
      for(const line of command.lines){
        if(typeof line.amount!=="string"||! /^-?\d+$/.test(line.amount))throw Error("INVALID");
        const value=BigInt(line.amount);if(value===0n||!line.account)throw Error("INVALID");
        sum+=value;const a=JSON.stringify([k,line.account]);next.set(a,(next.get(a)||0n)+value);
      }
      if(sum!==0n)throw Error("UNBALANCED");
      const nextStock=(stock.get(k)||0n)+BigInt(command.stockDelta||"0");if(nextStock<0n)throw Error("NEGATIVE_STOCK");
      for(const [a,v] of next)accounts.set(a,v);stock.set(k,nextStock);events.set(event,fingerprint);
      return "posted";
    }
    return {post,close:s=>closed.add(key(s)),balance:(s,a)=>accounts.get(JSON.stringify([key(s),a]))||0n,quantity:s=>stock.get(key(s))||0n,events:()=>events.size};
  }
  const command=(s,source,lines,stockDelta="0")=>({scope:s,source,lines:lines.map(([account,amount])=>({account,amount:String(amount)})),stockDelta});
  const opening=command(scope,"opening",[["Cash",1000000],["Equity",-1000000]]);
  const grn=command(scope,"grn",[["Inventory",500000],["GRNI",-500000]],"100");
  const bill=command(scope,"bill",[["GRNI",500000],["AP",-500000]]);
  const ship=command(scope,"ship",[["COGS",100000],["Inventory",-100000]],"-20");
  const inv=command(scope,"invoice",[["AR",160000],["Revenue",-160000]]);
  const collect=command(scope,"collect",[["Cash",100000],["AR",-100000]]);
  const pay=command(scope,"pay",[["AP",200000],["Cash",-200000]]);
  const credit=command(scope,"credit",[["Revenue",16000],["AR",-16000]]);
  const ret=command(scope,"return",[["Inventory",10000],["COGS",-10000]],"2");
  const l=ledger();
  check("Opening and purchase receipts/bill",()=>{[opening,grn,bill].forEach(c=>l.post(scope,c));return l.balance(scope,"GRNI")===0n&&l.balance(scope,"AP")===-500000n&&l.quantity(scope)===100n});
  check("Ship, invoice, collect, pay and reconcile",()=>{[ship,inv,collect,pay].forEach(c=>l.post(scope,c));return l.balance(scope,"Cash")===900000n&&l.balance(scope,"AR")===60000n&&l.balance(scope,"AP")===-300000n&&l.balance(scope,"Inventory")===400000n&&l.quantity(scope)===80n&&l.balance(scope,"Revenue")+l.balance(scope,"COGS")===-60000n});
  check("Retry exact command has no side effects",()=>{let n=l.events();return l.post(scope,pay)==="duplicate"&&l.events()===n&&l.balance(scope,"Cash")===900000n});
  check("Same source changed payload rejected",()=>expectError(()=>l.post(scope,{...pay,stockDelta:"1"}),"IDEMPOTENCY"));
  check("Unbalanced journal rejected atomically",()=>{const n=l.events(),before=l.balance(scope,"Cash");return expectError(()=>l.post(scope,command(scope,"bad",[["Cash",100],["AR",-99]])),"UNBALANCED")&&l.events()===n&&l.balance(scope,"Cash")===before});
  check("Negative stock rejected without ledger mutation",()=>{const n=l.events(),before=l.balance(scope,"Inventory");return expectError(()=>l.post(scope,command(scope,"oversell",[["COGS",100],["Inventory",-100]],"-81")),"NEGATIVE_STOCK")&&l.events()===n&&l.balance(scope,"Inventory")===before&&l.quantity(scope)===80n});
  check("Cross-tenant posting denied",()=>expectError(()=>l.post(other,opening),"SCOPE")&&l.balance(other,"Cash")===0n);
  check("Same source allowed in distinct scope",()=>l.post(other,command(other,"opening",[["Cash",100],["Equity",-100]]))==="posted"&&l.balance(other,"Cash")===100n&&l.balance(scope,"Cash")===900000n);
  check("Return and credit reconcile",()=>{[credit,ret].forEach(c=>l.post(scope,c));return l.quantity(scope)===82n&&l.balance(scope,"Inventory")===410000n&&l.balance(scope,"AR")===44000n&&l.balance(scope,"Revenue")+l.balance(scope,"COGS")===-54000n&&l.balance(scope,"Cash")+l.balance(scope,"AR")+l.balance(scope,"Inventory")===1354000n&&-l.balance(scope,"AP")-l.balance(scope,"Equity")-l.balance(scope,"Revenue")-l.balance(scope,"COGS")===1354000n});
  check("Closed period denies new posting",()=>{l.close(scope);return expectError(()=>l.post(scope,command(scope,"late",[["Cash",100],["AR",-100]])),"CLOSED")});
  return results;
}
const results = runSpike();
console.log(JSON.stringify(results, null, 2));
if (results.some(x => x.status !== 'PASS')) process.exitCode = 1;
