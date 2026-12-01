import { UNIFIED_POLICY_TEMPLATE } from './modules/subscription/unified-policy-template.js';
import { onRequest as handle } from './[[path]].js';
const values = new Map(Object.entries({
  worker_settings_v1: JSON.stringify({mytoken:'fixture', enableTrafficNode:false, enableAccessLog:false, transformConfigMode:'custom_template', transformConfig:'custom:trial'}),
  misub_rule_templates_v1: JSON.stringify([{id:'trial',content:UNIFIED_POLICY_TEMPLATE.replace('[MiSub]', '[MiSub]\nshadowrocket-rule-bundle = true').replace('MATCH,PROXY','MATCH,DIRECT')}]),
  misub_subscriptions_v1: JSON.stringify([{id:'dummy',name:'US-Test',url:'trojan://sample@node.example:443#US-Test',enabled:true}]),
}));
export async function onRequest(context) {
  const url = new URL('/fixture',context.request.url);
  const format = new URL(context.request.url).searchParams.get('format') || 'shadowrocket';
  if (!['shadowrocket','clash','base64'].includes(format)) return new Response(null,{status:400});
  url.searchParams.set('target',format);
  if (format === 'shadowrocket') url.searchParams.set('client','shadowrocket');
  if (format === 'clash') url.searchParams.set('client','windows-mihomo');
  const kv = {
    get: async key => values.get(key) ?? null,
    put: async (key,value) => values.set(key,value),
    delete: async key => values.delete(key),
    list: async () => ({keys:[],list_complete:true}),
  };
  return handle({ ...context, request:new Request(url,{headers:{'User-Agent':format === 'shadowrocket' ? 'Shadowrocket' : 'Mihomo'}}), env:{MISUB_KV:kv,ASSETS:context.env.ASSETS}, waitUntil:p=>context.waitUntil(p) });
}
