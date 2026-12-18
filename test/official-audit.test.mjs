import test from 'node:test';
import assert from 'node:assert/strict';
import {compareOfficialAccountSnapshots} from './helpers/official-audit.mjs';

const account = () => ({
  userTier:{id:'official',availableCredits:[{creditAmount:'100'}]},
  remoteCascadeModelConfigOverride:{clientModelConfigs:[{
    modelId:'official',disabled:false,quotaInfo:{remainingFraction:0.8,resetTime:{seconds:'100',nanos:0}},
  }]},
});

test('official audit reports nested remote-model reset clocks separately from account data',()=>{
 const before=account(),after=structuredClone(before);
 after.remoteCascadeModelConfigOverride.clientModelConfigs[0].quotaInfo.resetTime={seconds:'101',nanos:10};
 const result=compareOfficialAccountSnapshots(before,after);
 assert.deepEqual(result.stable,[]);
 assert.deepEqual(result.resetTimes,[
  'remoteCascadeModelConfigOverride.clientModelConfigs.0.quotaInfo.resetTime.seconds',
  'remoteCascadeModelConfigOverride.clientModelConfigs.0.quotaInfo.resetTime.nanos',
 ]);
 assert.equal(before.remoteCascadeModelConfigOverride.clientModelConfigs[0].quotaInfo.resetTime.seconds,'100');
});

test('official audit still rejects credits, quota balances, permissions, IDs and missing reset structures',()=>{
 for(const mutate of [
  a=>{a.userTier.availableCredits[0].creditAmount='99'},
  a=>{a.remoteCascadeModelConfigOverride.clientModelConfigs[0].quotaInfo.remainingFraction=0.7},
  a=>{a.remoteCascadeModelConfigOverride.clientModelConfigs[0].disabled=true},
  a=>{a.remoteCascadeModelConfigOverride.clientModelConfigs[0].modelId='other'},
  a=>{delete a.remoteCascadeModelConfigOverride.clientModelConfigs[0].quotaInfo.resetTime},
  a=>{delete a.remoteCascadeModelConfigOverride.clientModelConfigs[0].quotaInfo.resetTime.seconds},
  a=>{a.remoteCascadeModelConfigOverride.clientModelConfigs[0].quotaInfo.resetTime.seconds='invalid'},
  a=>{a.remoteCascadeModelConfigOverride.clientModelConfigs[0].quotaInfo.resetTime.nanos=-1},
  a=>{a.userTier.resetTime={seconds:'101'}},
 ]){
  const before=account(),after=structuredClone(before);mutate(after);
  assert.ok(compareOfficialAccountSnapshots(before,after).stable.length>0);
 }
});
