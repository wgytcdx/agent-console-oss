#!/usr/bin/env node
import {parseArgs} from 'node:util'
import {runDashboardUiSmoke} from '../src/ui-smoke.mjs'

const {values}=parseArgs({options:{
  'target-url':{type:'string'},
  'dashboard-dir':{type:'string'}
}})
const result=await runDashboardUiSmoke({
  targetUrl:values['target-url'],
  token:process.env.UI_SMOKE_TOKEN,
  dashboardDir:values['dashboard-dir']
})
console.log(JSON.stringify(result))
process.exitCode=result.passed || result.skipped ? 0 : 1
