import {createOpenAI} from '@ai-sdk/openai';
import {createOpenAICompatible} from '@ai-sdk/openai-compatible';
import {defaultSettingsMiddleware,wrapLanguageModel} from 'ai';
import type {modelSettings} from './config';

type Settings=Awaited<ReturnType<typeof modelSettings>>;

export function usesOfficialOpenAI(baseUrl:string){
  return baseUrl.replace(/\/$/,'')==='https://api.openai.com/v1';
}

export function isGpt62(model:string){
  return /^gpt-6\.2-(?:sol|astra)(?:-\d{4}-\d{2}-\d{2})?$/.test(model);
}

export function compatibleProvider(settings:Settings){
  if(!settings.apiKey)throw new Error('Connect a model provider in Settings first.');
  return createOpenAICompatible({name:'roost',baseURL:settings.baseUrl,apiKey:settings.apiKey,supportsStructuredOutputs:true});
}

export function chatModel(settings:Settings,modelId=settings.model){
  if(!usesOfficialOpenAI(settings.baseUrl)||!isGpt62(modelId))return compatibleProvider(settings).chatModel(modelId);
  if(!settings.apiKey)throw new Error('Connect a model provider in Settings first.');
  const openai=createOpenAI({apiKey:settings.apiKey,baseURL:'https://api.openai.com/v1',fetch:(url,options)=>fetch(url,{...options,redirect:'error'})});
  // The native adapter uses completion-token limits for reasoning models.
  return wrapLanguageModel({model:openai.chat(modelId),middleware:defaultSettingsMiddleware({settings:{providerOptions:{openai:{reasoningEffort:'low'}}}})});
}
