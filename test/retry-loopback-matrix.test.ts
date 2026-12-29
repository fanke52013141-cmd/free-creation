// @vitest-environment node
import { beforeAll, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const receipts = [
  'valid provider JSON followed by a failed receipt sink never offers a second purchase',
  ...['lost-ack','delta-reset','503','timeout','same-error-text','control-valid'].map(x=>'paid request receipt boundary: '+x),
  ...['unverified-provider-text','known-local-refusal','completed-without-extra-consent','completed-with-new-consent'].map(x=>'structured evidence: '+x),
  ...['valid','running-id-lost','delta-reset','delta-contradiction','503','bad-json-granted','bad-json-not-granted','zero',
    'loop','composite','controlled','same-error-text','wrong-terminal','known-no-send','plain-429','cancel-backoff'].map(x=>'real AI executor with unique local HTTP receipts: '+x)
]
let labels = new Set<string>()
beforeAll(async()=>{
  // A separate actual local HTTP receiver counts accepted requests. Launch using
  // the same Node ABI/runtime as vitest - no paid calls and no reused TAP report.
  const {stdout}=await promisify(execFile)(process.execPath, ['--experimental-transform-types',
    '--disable-warning=ExperimentalWarning','--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    '--import','./scripts/qa-paid-retry-loader.mjs','--test','--test-reporter=tap',
    'test/retry-node-receiver.node.mjs','test/retry-transport-proof.node.mjs','test/retry-observer-boundary.node.mjs'],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1',FC_QA_SOURCE:process.cwd(),FC_QA_ZOD:''},timeout:100000,maxBuffer:3000000})
  labels=new Set(Array.from(stdout.matchAll(/^ok \d+ - (.+)$/gm), m=>m[1].trim()))
  expect(labels.size).toEqual(receipts.length)
},120000)
it.each(receipts)('verified loopback: %s', label=>expect(labels.has(label)).toBe(true))
