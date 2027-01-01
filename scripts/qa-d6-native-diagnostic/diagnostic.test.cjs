'use strict'
const test=require('node:test'),a=require('node:assert/strict'),{classify,parsePointer}=require('./diagnostic.cjs')
test('fixed native stack line projects a safe exact stage enum only',()=>{
 const raw='TimeoutError: synthetic private content sk-'+('a'.repeat(30))+'\n at main (Z:\\private\\fixtures\\agent-flow-plan-native.cjs:26:45)'
 const result=classify(raw);a.deepEqual(result,{stage:'PLAN_COMPOSER_OPEN',error:'TIMEOUT',basis:'fixed-stack-line'});a(!JSON.stringify(result).includes('private'))
})
test('fixed original labels only, no raw text in fallback',()=>a.deepEqual(classify('TimeoutError waiting for 方案 v2 · 尚未执行, private payload'),{stage:'VISIBLE_PREVIEW_V2',error:'TIMEOUT',basis:'fixed-label-hint'}))
test('unrecognized dynamic message does not disclose data or invent stage',()=>a.deepEqual(classify('arbitrary user note and absolute path'),{stage:'UNKNOWN_FIXED_STAGE',error:'UNKNOWN_ERROR',basis:'unresolved'}))
test('real fixture process failure retains separate category and no path',()=>a.deepEqual(classify('D6_verify_FAILED'),{stage:'PERSISTED_CANCEL_VERIFY',error:'FIXTURE_PROCESS',basis:'fixed-label-hint'}))
test('spawn failure explicit and enum bounded',()=>a.deepEqual(classify('',true),{stage:'UNKNOWN_FIXED_STAGE',error:'HARNESS_SPAWN_ERROR',basis:'unresolved'}))

const pointerRows=[[1366,768,true],[1366,768,false],[960,640,true],[680,700,true]].map(([width,height,withDrawer])=>({width,height,withDrawer,failed:false,discardCalls:1,confirmCalls:0,clicks:1,pointerDown:1,state:'discarded',drawer:withDrawer,active:0,canvasNodes:0}))
const pointerLines=rows=>['QA browser: chromium 151.0.7922.34',...rows.map(row=>JSON.stringify(row))]
test('all four mounted viewport receipts require exact observed click and final state',()=>{
 const r=parsePointer(pointerLines(pointerRows))
 a.equal(r.valid,true);a.equal(r.cases.length,4);a(r.cases.every(c=>c.passed&&c.occurrences===1))
})
test('old observed pointerdown with lost click and discarded panel remains a red case',()=>{
 const old={...pointerRows[0],failed:true,discardCalls:0,clicks:0,state:'preview',drawer:false,active:1}
 const r=parsePointer(pointerLines([old]))
 a.equal(r.valid,false);a.equal(r.cases[0].passed,false);a.equal(r.cases[0].observation.clicks,0);a.equal(r.cases[0].observation.discardCalls,0)
 a.equal(r.cases[1].occurrences,0)
})
test('missing, duplicate, malformed or extra private fields cannot be promoted',()=>{
 a.equal(parsePointer(pointerLines(pointerRows.slice(0,3))).valid,false)
 a.equal(parsePointer(pointerLines([...pointerRows,pointerRows[0]])).valid,false)
 const r=parsePointer(pointerLines([{...pointerRows[0],private:'synthetic-secret'},...pointerRows.slice(1)]))
 a.equal(r.valid,false);a.equal(r.malformed,1);a(!JSON.stringify(r).includes('synthetic-secret'))
 a.equal(parsePointer(pointerRows.map(row=>JSON.stringify(row))).valid,false)
 a.equal(parsePointer([...pointerLines(pointerRows),'QA browser: chrome 151.0.0.0']).valid,false)
})
