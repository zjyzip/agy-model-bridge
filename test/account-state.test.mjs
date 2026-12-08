import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeNativeModelState,accountStateFingerprint} from '../lib/native-model-state.mjs';

test('model refresh preserves account, subscription, entitlements, credits and identity exactly',()=>{
 const userTier={id:'official-tier',upgradeSubscriptionUri:'https://official.example/upgrade',usesGcpTos:false};
 const planStatus={credits:123n,planInfo:{canBuyMoreCredits:true}};
 const current={email:'synthetic@example.invalid',pro:true,isAdc:false,userTier,planStatus,userFeatures:['official'],permissions:{useOfficial:true},cascadeModelConfigData:{clientModelConfigs:[{modelId:'official'}],clientModelSorts:[],groupedModels:{},defaultOverrideModelConfig:{model:'official-default'},battleModeModelConfigs:[{model:'battle'}],errorMessage:'official-message'}};
 const next=mergeNativeModelState(current,{clientModelConfigs:[{modelId:'official'},{modelId:'agy-native-test'}],clientModelSorts:[{name:'Recommended'}],groupedModels:{external:{}},userTier:{id:'must-not-be-used'},defaultOverrideModelConfig:{model:'changed'},battleModeModelConfigs:[]});
 assert.equal(accountStateFingerprint(next),accountStateFingerprint(current));
 assert.equal(next.userTier,userTier);assert.equal(next.planStatus,planStatus);
 assert.equal(next.cascadeModelConfigData.defaultOverrideModelConfig,current.cascadeModelConfigData.defaultOverrideModelConfig);
 assert.equal(next.cascadeModelConfigData.battleModeModelConfigs,current.cascadeModelConfigData.battleModeModelConfigs);
 assert.equal(next.cascadeModelConfigData.errorMessage,'official-message');
 assert.equal(next.cascadeModelConfigData.clientModelConfigs.length,2);
 assert.equal(current.cascadeModelConfigData.clientModelConfigs.length,1);
});
test('model refresh preserves latest official quotaInfo while importing directory metadata',()=>{
 const quotaInfo={remainingFraction:0.42,resetTime:{seconds:1900000000n}};
 const current={cascadeModelConfigData:{clientModelConfigs:[{modelId:'official-a',label:'Old label',quotaInfo},{modelId:'official-b',quotaInfo:{remainingFraction:0.8}}]}};
 const next=mergeNativeModelState(current,{clientModelConfigs:[{modelId:'official-a',label:'Fresh label',quotaInfo:{remainingFraction:0.9}},{modelId:'official-b',label:'Fresh B'},{modelId:'agy-native-test',label:'Third party'}]});
 assert.equal(next.cascadeModelConfigData.clientModelConfigs[0].label,'Fresh label');
 assert.equal(next.cascadeModelConfigData.clientModelConfigs[0].quotaInfo,quotaInfo);
 assert.deepEqual(next.cascadeModelConfigData.clientModelConfigs[1].quotaInfo,{remainingFraction:0.8});
 assert.equal(next.cascadeModelConfigData.clientModelConfigs[2].quotaInfo,undefined);
});
test('model refresh does not invent or remove an official upgrade link',()=>{
 for(const tier of [undefined,{id:'official',upgradeSubscriptionUri:'https://official.example/upgrade'},{id:'official'}]){
  const current={userTier:tier,pro:false,cascadeModelConfigData:{clientModelConfigs:[]}};
  const next=mergeNativeModelState(current,{clientModelConfigs:[]});
  assert.deepEqual(next.userTier,tier);assert.equal(accountStateFingerprint(next),accountStateFingerprint(current));
 }
});
test('invalid model response fails before an account mutation can be made',()=>{
 assert.throws(()=>mergeNativeModelState({userTier:{id:'official'}},{}),/模型目录格式/);
});
