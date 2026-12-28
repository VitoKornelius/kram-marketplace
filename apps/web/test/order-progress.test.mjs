import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
const exports={};runInNewContext(ts.transpileModule(readFileSync(new URL('../src/fulfillment/progress-model.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports});
const {orderMilestones,orderGuidance}=exports;
const order={id:'o',status:'PAID',createdAt:'2026-11-18T10:00:00Z',confirmedAt:null,processingAt:null,shippedAt:null,completedAt:null,history:[{toStatus:'PAID',createdAt:'2026-11-18T10:01:00Z'}],shipment:null,completionAuthority:null,dispute:null,returnRequest:null,availableActions:['CONFIRM'],checkoutId:'checkout',canConfirmReceipt:false};
test('timeline only marks recorded stages; gaps never fabricate dates or buyer consent',()=>{
 const steps=orderMilestones(order);assert.equal(steps[1].at,order.history[0].createdAt);assert.equal(steps[1].current,true);assert.equal(steps[2].recorded,false);
 const admin=orderMilestones({...order,status:'COMPLETED',completionAuthority:'ADMIN',completedAt:'2026-11-18T12:00:00Z'});assert.equal(admin[5].label,'Завершено');assert.equal(admin[3].recorded,false);
 assert.equal(orderMilestones({...order,status:'COMPLETED',completionAuthority:'BUYER'})[5].label,'Отримано');
 for(const status of ['CANCELLED','EXPIRED','REFUNDED','DISPUTED'])assert(orderMilestones({...order,status}).every(step=>!step.current));
});
test('next actions respect server capabilities and buyer/seller roles',()=>{
 assert.equal(orderGuidance(order,'SELLER').href,'#order-actions');assert.equal(orderGuidance({...order,availableActions:[]},'SELLER').href,'#order-resolution');
 assert.equal(orderGuidance(order,'BUYER').title,'Очікуємо підтвердження магазину');
 assert.equal(orderGuidance({...order,status:'PENDING_PAYMENT'},'BUYER').href,'/checkout/checkout');
 assert.match(orderGuidance({...order,status:'SHIPPED',canConfirmReceipt:false},'BUYER').description,/недоступне/);
 assert.match(orderGuidance({...order,status:'SHIPPED',canConfirmReceipt:true},'BUYER').description,/лише після/);
});
test('active disputes and returns override normal fulfillment guidance',()=>{
 assert.equal(orderGuidance({...order,status:'SHIPPED',dispute:{id:'d',status:'OPEN'}},'SELLER').href,'/seller/disputes/d');
 assert.equal(orderGuidance({...order,status:'SHIPPED',returnRequest:{id:'r',status:'APPROVED'}},'BUYER').href,'/returns/r');
 assert.equal(orderGuidance({...order,status:'REFUNDED',returnRequest:{id:'r',status:'APPROVED'}},'BUYER').href,'#order-history');
 assert.match(orderGuidance({...order,status:'COMPLETED',completionAuthority:'ADMIN'},'BUYER').description,/не підтвердження/);
});
