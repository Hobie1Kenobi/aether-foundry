// Post-reset extras (approved by Hobie 2026-11-23, t349u): public data only; seeds read from the
// secrets file per step, never printed. One step per call, never retries, hash logged before submit.
"use strict";
const fs=require("fs"),path=require("path");const hosts=require("../xrpl-hosts");const A=require("./accounts");
const SECRETS=process.env.AETHER_SECRETS||"/workspace/aether-foundry-secrets/.env";
const LOG=path.join(__dirname,"../../lab/reset-2026-11-25/rebuild-log.jsonl");
const FAUCET="https://faucet.altnet.rippletest.net/accounts";
const seed=n=>{const l=fs.readFileSync(SECRETS,"utf8").split("\n").find(x=>x.startsWith(n+"="));if(!l)throw new Error("missing "+n);return l.slice(n.length+1).trim().replace(/^['"]|['"]$/g,"");};
const by=Object.fromEntries([...A.HOUSE,...A.AUX].map(a=>[a.id,a.address]));
const W0=by.W0,W1=by.W1,W2=by.W2;
const AETH=v=>({currency:A.AETH_HEX,issuer:W0,value:String(v)});
const hex=s=>Buffer.from(s,"utf8").toString("hex").toUpperCase();
const STEPS={
 "reissue-lpb-50-w1":{signer:"W0_SEED",tx:{TransactionType:"Payment",Account:W0,Destination:W1,Amount:AETH(50)}},
 "fund-BUYER":{faucet:by.BUYER},
 "fund-STRANGER":{faucet:by.STRANGER},
 // CDS shop accounts (machines/credential-domain-shop/addresses.json); seeds already in the secrets file.
 "fund-CDS_AGENT":{faucet:"rDUj1USBUYVkfsP3zQPth5dRiSjMYmofwi"},
 "fund-CDS_STRANGER":{faucet:"rG91X9ECAZcr869v4Xw6kWY27m7UrcLqQp"},
 "fund-CDS_MINT":{faucet:"rBtvREuwPH5qhrDkZknAZ9yTqqqUr5zPdG"},
 "buyer-trust-aeth":{signer:"BUYER_SEED",tx:{TransactionType:"TrustSet",Account:by.BUYER,LimitAmount:AETH(1000000)}},
 "stranger-trust-aeth":{signer:"STRANGER_SEED",tx:{TransactionType:"TrustSet",Account:by.STRANGER,LimitAmount:AETH(1000000)}},
 "w0-issue-buyer":{signer:"W0_SEED",tx:{TransactionType:"Payment",Account:W0,Destination:by.BUYER,Amount:AETH(50)}},
 "w0-issue-stranger":{signer:"W0_SEED",tx:{TransactionType:"Payment",Account:W0,Destination:by.STRANGER,Amount:AETH(50)}},
 // Artifact #0: same taxon/flags/fee/URI as the pre-reset W2 NFT (snapshot), signed by W2's regular key.
 "w2-artifact-0":{signer:"W2_REGULAR_SEED",tx:{TransactionType:"NFTokenMint",Account:W2,NFTokenTaxon:20260927,Flags:8,TransferFee:1000,URI:hex("https://raw.githubusercontent.com/Hobie1Kenobi/aether-foundry/main/README.md")}},
};
const append=r=>fs.appendFileSync(LOG,JSON.stringify({at:new Date().toISOString(),...r})+"\n");
(async()=>{const id=process.argv[2];
 if(process.env.REBUILD_GO!=="2026-11-25")throw new Error("no go");
 if(process.env.CI||process.env.GITHUB_ACTIONS)throw new Error("refusing CI");
 const prior=fs.readFileSync(LOG,"utf8").split("\n").filter(Boolean).map(JSON.parse).filter(r=>r.step===id);
 if(prior.length)throw new Error("already attempted "+JSON.stringify(prior.at(-1)));
 const s=STEPS[id];if(!s)throw new Error("unknown");
 const c=await hosts.openClient(hosts.resolveWs(process.env),{networkId:1});
 try{
  if(s.faucet){
   try{await c.request({command:"account_info",account:s.faucet,ledger_index:"validated"});throw new Error("already funded");}catch(e){if(e.message==="already funded")throw e;}
   const r=await fetch(FAUCET,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({destination:s.faucet})});
   const b=await r.json().catch(()=>({}));const ok=r.ok&&b&&(b.account||b.amount);
   append({step:id,result:ok?"funded":`faucet_http_${r.status}`,hash:b.transactionHash||b.hash||null,amount:b.amount||null});
   console.log(id,ok?"funded":"faucet_http_"+r.status,b.transactionHash||b.hash||"");process.exitCode=ok?0:1;return;}
  const xrpl=require("xrpl");const w=xrpl.Wallet.fromSeed(seed(s.signer));
  const p=await c.autofill({...s.tx});const sg=w.sign(p);
  append({step:id,result:"submitted_unknown",hash:sg.hash});
  const r=await c.submitAndWait(sg.tx_blob);const res=r.result.meta.TransactionResult;
  const extra={};if(r.result.meta.nftoken_id)extra.nftoken_id=r.result.meta.nftoken_id;
  append({step:id,result:res,hash:sg.hash,ledger_index:r.result.ledger_index,...extra});
  console.log(id,res,sg.hash,JSON.stringify(extra));process.exitCode=res==="tesSUCCESS"?0:1;
 }finally{await c.disconnect();}
})().catch(e=>{console.error(String(e.message).replace(/s[1-9A-HJ-NP-Za-km-z]{25,}/g,"[redacted]"));process.exit(1)});
