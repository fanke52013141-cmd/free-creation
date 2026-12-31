'use strict'
const test=require('node:test'),a=require('node:assert/strict'),{classify}=require('./diagnostic.cjs')
test('fixed native stack line projects a safe exact stage enum only',()=>{
 const raw='TimeoutError: synthetic private content sk-'+('a'.repeat(30))+'\n at main (Z:\\private\\fixtures\\agent-flow-plan-native.cjs:26:45)'
 const result=classify(raw);a.deepEqual(result,{stage:'PLAN_COMPOSER_OPEN',error:'TIMEOUT',basis:'fixed-stack-line'});a(!JSON.stringify(result).includes('private'))
})
test('fixed original labels only, no raw text in fallback',()=>a.deepEqual(classify('TimeoutError waiting for 方案 v2 · 尚未执行, private payload'),{stage:'VISIBLE_PREVIEW_V2',error:'TIMEOUT',basis:'fixed-label-hint'}))
test('unrecognized dynamic message does not disclose data or invent stage',()=>a.deepEqual(classify('arbitrary user note and absolute path'),{stage:'UNKNOWN_FIXED_STAGE',error:'UNKNOWN_ERROR',basis:'unresolved'}))
test('real fixture process failure retains separate category and no path',()=>a.deepEqual(classify('D6_verify_FAILED'),{stage:'PERSISTED_CANCEL_VERIFY',error:'FIXTURE_PROCESS',basis:'fixed-label-hint'}))
test('spawn failure explicit and enum bounded',()=>a.deepEqual(classify('',true),{stage:'UNKNOWN_FIXED_STAGE',error:'HARNESS_SPAWN_ERROR',basis:'unresolved'}))
