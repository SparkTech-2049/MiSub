import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { ProcessorService } from '../../functions/services/processor-service.js';
import yaml from 'js-yaml';
import {
  renderShadowrocketConfig,
  renderShadowrocketProxy,
} from '../../functions/modules/subscription/render-shadowrocket.js';
import { parseShadowrocketRuleBundle } from '../../functions/modules/subscription/shadowrocket-rule-bundle.js';
import {
  manualProxyKeys,
  sortShadowrocketProxies,
  sortShadowrocketNodeList,
} from '../../functions/modules/subscription/shadowrocket-order.js';

const options = {
  targetFormat: 'shadowrocket',
  subName: 'iOS-Shadowrocket',
  combinedNodeList: [
    'trojan://test@hk.example.com:443#HK-01',
    'vless://11111111-1111-4111-8111-111111111111@us.example.com:443?security=reality&sni=example.com&pbk=PUBLIC_KEY&sid=abcd&spx=%2F&fp=chrome&flow=xtls-rprx-vision#US-Self-LA',
    'trojan://test@us2.example.com:443#US-02',
    'trojan://test@sg.example.com:443#SG-01',
    'trojan://test@jp.example.com:443#JP-01',
  ].join('\n'),
  config: {},
  builtinOptions: { clientProfile: 'shadowrocket', strictPolicies: true, ruleLevel: 'none' },
  templateSource: { kind: 'builtin', value: 'unified_proxy_management' },
};

describe('Shadowrocket native configuration', () => {
  it('exports a complete native conf with inline nodes, policies and service rules', async () => {
    const output = await ProcessorService.renderOutput(options);
    expect(output.fileName).toBe('iOS-Shadowrocket.conf');
    expect(output.contentType).toBe('text/plain; charset=utf-8');
    for (const section of ['General', 'Proxy', 'Proxy Group', 'Rule']) {
      expect(output.content).toContain(`[${section}]`);
    }
    expect(output.content).not.toContain('proxies:');
    expect(output.content).toMatch(
      /US-Self-LA = vless, us\.example\.com, 443, .*password=11111111/
    );
    expect(output.content).toContain('pbk=PUBLIC_KEY');
    expect(output.content).toContain('sid=abcd');
    expect(output.content).toContain('xtls=2');
    expect(output.content).toContain('fp=chrome');
    expect(output.content).toContain('DOMAIN-SUFFIX,chatgpt.com,OpenAI-US,force-remote-dns');
    expect(output.content).toContain('FINAL,MiSub 默认代理');
    expect(output.content).toContain('ipv6 = false');
    expect(output.content).toContain('udp-policy-not-supported-behaviour = REJECT');
    expect(output.content).not.toMatch(/PROCESS-NAME|tun:|fallback-dns-server = system/);
  });

  it('retains AI groups as REJECT when US nodes disappear', async () => {
    const output = await ProcessorService.renderOutput({
      ...options,
      combinedNodeList: options.combinedNodeList
        .split('\n')
        .filter((line) => !line.includes('#US-'))
        .join('\n'),
    });
    expect(output.content).toMatch(/OpenAI-US = select, REJECT/);
    expect(output.content).toContain('DOMAIN-SUFFIX,chatgpt.com,OpenAI-US,force-remote-dns');
  });

  it('uses the selected server only for rules with use-selected-proxy', async () => {
    const template = {
      id: 'selected-proxy',
      content: [
        '[Proxy Group]',
        'PROXY = select, US-Self-LA, HK-01',
        'Google-US = select, US-Self-LA',
        '[Rule]',
        'DOMAIN-SUFFIX,bybit.com,PROXY,use-selected-proxy,force-remote-dns',
        'RULE-SET,https://example.org/crypto.list,PROXY,use-selected-proxy',
        'DOMAIN-SUFFIX,example.com,PROXY,force-remote-dns',
        'MATCH,DIRECT',
      ].join('\n'),
    };
    const output = await ProcessorService.renderOutput({
      ...options,
      templateSource: { kind: 'custom', value: template.id },
      storageAdapter: { get: async () => [template] },
    });
    expect(output.content).toContain('DOMAIN-SUFFIX,bybit.com,PROXY,force-remote-dns');
    expect(output.content).toContain('RULE-SET,https://example.org/crypto.list,PROXY');
    expect(output.content).toContain('DOMAIN-SUFFIX,example.com,MiSub 默认代理,force-remote-dns');
    expect(output.content).not.toContain('use-selected-proxy');
  });

  it('routes known YouTube API hosts through the explicit YouTube policy before Google-US', async () => {
    const apiRules = [
      'DOMAIN,youtube.googleapis.com,YouTube,force-remote-dns',
      'DOMAIN,youtubeembeddedplayer.googleapis.com,YouTube,force-remote-dns',
      'DOMAIN,youtubei.googleapis.com,YouTube,force-remote-dns',
    ];
    const template = {
      id: 'youtube',
      content: [
        '[Proxy Group]',
        'YouTube = select, US-Self-LA, US-02',
        'Google-US = select, US-Self-LA',
        '[Rule]',
        ...apiRules,
        'DOMAIN,maps.googleapis.com,Google-US',
        'MATCH,DIRECT',
      ].join('\n'),
    };
    const output = await ProcessorService.renderOutput({
      ...options,
      templateSource: { kind: 'custom', value: template.id },
      storageAdapter: { get: async () => [template] },
    });
    const rules = output.content.split('[Rule]\n')[1].trim().split('\n');
    const googleRule = 'DOMAIN-SUFFIX,googleapis.com,Google-US,force-remote-dns';
    expect(rules).toContain(googleRule);
    for (const rule of apiRules) {
      expect(rules).toContain(rule);
      expect(rules.indexOf(rule)).toBeLessThan(rules.indexOf(googleRule));
    }
    expect(rules.indexOf('DOMAIN,maps.googleapis.com,Google-US,force-remote-dns')).toBeGreaterThan(
      rules.indexOf(googleRule)
    );
  });

  it('serves the local rule snapshot before the upstream publication finishes', async () => {
    vi.resetModules();
    const { loadShadowrocketRuleBundle } = await import(
      '../../functions/modules/subscription/shadowrocket-rule-bundle.js'
    );
    const snapshot = ['# Shadowrocket-Rule-Sets v1', ...Array.from({ length: 50 }, (_, i) =>
      `DOMAIN,example${i}.com,PROXY,force-remote-dns`
    )].join('\n');
    let finishFetch;
    const upstream = new Promise((resolve) => { finishFetch = resolve; });
    const fetch = vi.fn(() => upstream);
    const assets = { fetch: vi.fn(async () => new Response(snapshot)) };
    const kv = { get: vi.fn(async () => null), put: vi.fn(async () => {}) };
    let refresh;
    const context = { assets, kv, origin: 'https://misub.example', waitUntil: (promise) => { refresh = promise; } };
    vi.stubGlobal('fetch', fetch);
    try {
      const local = await loadShadowrocketRuleBundle(context);
      expect(local.rules.filter(({ key }) => key)).toHaveLength(50);
      expect(local).toMatchObject({
        source: 'bootstrap',
        version: createHash('sha256').update(snapshot).digest('hex').slice(0, 12),
        checkedAt: undefined,
      });
      expect(assets.fetch.mock.calls[0][0].url).toBe('https://misub.example/rules/shadowrocket-bootstrap.txt');
      expect(fetch).toHaveBeenCalledOnce();
      expect(kv.put).not.toHaveBeenCalled();
      finishFetch(new Response(snapshot + '\nDOMAIN,new.example,PROXY,force-remote-dns'));
      await refresh;
      expect(kv.put).toHaveBeenCalledOnce();
      const published = await loadShadowrocketRuleBundle(context);
      expect(published.rules.filter(({ key }) => key)).toHaveLength(51);
      expect(published).toMatchObject({ source: 'github', checkedAt: expect.any(Number) });
      expect(published.version).not.toBe(local.version);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the version and last successful check from an existing snapshot when refresh fails', async () => {
    vi.resetModules();
    const { loadShadowrocketRuleBundle } = await import(
      '../../functions/modules/subscription/shadowrocket-rule-bundle.js'
    );
    const snapshot = ['# Shadowrocket-Rule-Sets v1', ...Array.from({ length: 50 }, (_, i) =>
      `DOMAIN,cache${i}.example,PROXY,force-remote-dns`
    )].join('\n');
    const checkedAt = Date.now() - 2 * 60 * 60 * 1000;
    const version = createHash('sha256').update(snapshot).digest('hex').slice(0, 12);
    const assets = { fetch: vi.fn() };
    const kv = { get: vi.fn(async () => `${checkedAt}\n${snapshot}`), put: vi.fn() };
    const waitUntil = vi.fn();
    const context = { assets, kv, waitUntil };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
    try {
      const loaded = await loadShadowrocketRuleBundle(context);
      expect(loaded).toMatchObject({ source: 'cache', version, checkedAt });
      expect(waitUntil).toHaveBeenCalledOnce();
      await waitUntil.mock.calls[0][0];
      expect(await loadShadowrocketRuleBundle(context)).toBe(loaded);
      expect(assets.fetch).not.toHaveBeenCalled();
      expect(kv.put).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses a published bundle only for an opted-in native profile and keeps local rules first', async () => {
    const entries = Array.from({ length: 50 }, (_, i) =>
      `DOMAIN,site${i}.example,PROXY,force-remote-dns`
    );
    const bundle = ['# Shadowrocket-Rule-Sets v1', 'DOMAIN-SUFFIX,chatgpt.com,DIRECT', ...entries].join('\n');
    const template = {
      id: 'native-aggregate',
      content: '[MiSub]\nshadowrocket-rule-bundle=true\n[Rule]\nDOMAIN-SUFFIX,chatgpt.com,OpenAI-US\nMATCH,DIRECT\n[custom]\ncustom_proxy_group=OpenAI-US`select`US\ncustom_proxy_group=PROXY`select`US',
    };
    const custom = {
      ...options,
      templateSource: { kind: 'custom', value: template.id },
      storageAdapter: { get: async () => [template] },
    };
    const fetch = vi.fn(async () => new Response(bundle));
    vi.stubGlobal('fetch', fetch);
    try {
      await ProcessorService.renderOutput({
        ...custom, targetFormat: 'clash', builtinOptions: { ...options.builtinOptions, clientProfile: 'windows-mihomo' },
      });
      expect(fetch).not.toHaveBeenCalled();
      const output = await ProcessorService.renderOutput(custom);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'manual' }));
      expect(output.headers['X-MiSub-Shadowrocket-Rules']).toBe('aggregated');
      const version = createHash('sha256').update(bundle).digest('hex').slice(0, 12);
      expect(output.headers['X-MiSub-Shadowrocket-Rules-Version']).toBe(version);
      expect(output.headers['X-MiSub-Shadowrocket-Rules-Source']).toBe('github');
      const checkedAt = output.headers['X-MiSub-Shadowrocket-Rules-Checked-At'];
      expect(new Date(checkedAt).toISOString()).toBe(checkedAt);
      expect(output.content).toContain(`# X-MiSub-Shadowrocket-Rules-Version: ${version}`);
      expect(output.content).toContain('# X-MiSub-Shadowrocket-Rules-Source: github');
      expect(output.content).toContain(`# X-MiSub-Shadowrocket-Rules-Checked-At: ${checkedAt}`);
      expect(output.content).toContain('DOMAIN-SUFFIX,chatgpt.com,OpenAI-US,force-remote-dns');
      expect(output.content).not.toContain('DOMAIN-SUFFIX,chatgpt.com,DIRECT');
      const added = 'DOMAIN,site0.example,MiSub 默认代理,force-remote-dns';
      expect(output.content).toContain(added);
      expect(output.content.indexOf(added)).toBeLessThan(output.content.indexOf('FINAL,DIRECT'));
      expect(() => parseShadowrocketRuleBundle(`${bundle}\n[MITM]`)).toThrow();
      expect(() => parseShadowrocketRuleBundle(`${bundle}\n${entries[0]}`)).toThrow();

      const fallback = await ProcessorService.renderOutput({
        ...custom,
        storageAdapter: { get: async () => [{
          ...template, content: template.content.replace('MATCH,DIRECT', 'MATCH,PROXY'),
        }] },
      });
      expect(fallback.headers['X-MiSub-Shadowrocket-Rules']).toBe('local-fallback');
      expect(fallback.headers['X-MiSub-Shadowrocket-Rules-Version']).toBe('none');
      expect(fallback.headers['X-MiSub-Shadowrocket-Rules-Source']).toBe('local-fallback');
      expect(fallback.headers['X-MiSub-Shadowrocket-Rules-Checked-At']).toBe('unknown');
      expect(fallback.content).not.toContain(added);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('pins the actual manual account first, groups other nodes by region and leaves info last', () => {
    const sources = [
      { name: '自建洛杉矶', url: 'trojan://self@self.example.com:443#old-name', enabled: true },
      { name: '未选中的自建', url: 'trojan://absent@absent.example.com:443#absent', enabled: true },
    ];
    const preferred = manualProxyKeys(sources);
    const proxies = [
      { name: 'JP-01', type: 'trojan', server: 'jp.example.com', port: 443, password: 'jp' },
      { name: 'HK-01', type: 'trojan', server: 'hk.example.com', port: 443, password: 'hk' },
      { name: 'US-02', type: 'trojan', server: 'us.example.com', port: 443, password: 'us' },
      { name: '流量: 1,000 GB', type: 'http', server: 'info.example.com', port: 80 },
      { name: 'US-03', type: 'trojan', server: 'us3.example.com', port: 443, password: 'us' },
      {
        name: 'US-Self-LA',
        type: 'trojan',
        server: 'self.example.com',
        port: 8443,
        password: 'self',
      },
    ];
    expect(sortShadowrocketProxies(proxies, preferred).map((proxy) => proxy.name)).toEqual([
      'US-Self-LA',
      'US-02',
      'US-03',
      'HK-01',
      'JP-01',
      '流量: 1,000 GB',
    ]);
    expect(proxies[0].name).toBe('JP-01');
    const raw = [
      'trojan://a@hk.example.com:443#HK-01',
      sources[0].url,
      'unknown://keep-me#unknown',
    ].join('\n');
    const sorted = sortShadowrocketNodeList(raw, preferred).trim().split('\n');
    expect(sorted[0]).toBe(sources[0].url);
    expect(new Set(sorted)).toEqual(new Set(raw.split('\n')));
  });

  it('orders manual nodes by pinyin before airport nodes, ignoring leading flags', () => {
    const sanJose = `trojan://sj@sj.example.com:443#${encodeURIComponent('🇺🇸 圣何塞')}`;
    const losAngeles = `trojan://la@la.example.com:443#${encodeURIComponent('洛杉矶')}`;
    const beijing = `trojan://bj@bj.example.com:443#${encodeURIComponent('🇨🇳 北京')}`;
    const airport = 'trojan://airport@airport.example.com:443#US-01';
    const preferred = manualProxyKeys([
      { name: '🇺🇸 圣何塞', url: sanJose },
      { name: '洛杉矶', url: losAngeles },
      { name: '🇨🇳 北京', url: beijing },
    ]);
    const nodeList = [airport, sanJose, losAngeles, beijing].join('\n');

    expect(sortShadowrocketNodeList(nodeList, preferred).trim().split('\n')).toEqual([
      beijing,
      losAngeles,
      sanJose,
      airport,
    ]);
  });

  it('preserves SS credentials and rejects unimplemented fields or ambiguous credentials', () => {
    expect(
      renderShadowrocketProxy({
        name: 'US-SS',
        type: 'ss',
        server: 'ss.example.com',
        port: 443,
        cipher: '2022-blake3-aes-256-gcm',
        password: 'AAAA==',
        udp: true,
      })
    ).toContain('method=2022-blake3-aes-256-gcm, password=AAAA==');
    expect(() =>
      renderShadowrocketProxy({
        name: 'US-SS',
        type: 'ss',
        server: 'ss.example.com',
        port: 443,
        cipher: 'aes-256-gcm',
        password: 'a,b',
      })
    ).toThrow(/safely encode/);
    expect(() =>
      renderShadowrocketProxy({
        name: 'US',
        type: 'vless',
        server: 'us.example.com',
        port: 443,
        uuid: 'id',
        network: 'xhttp',
      })
    ).toThrow(/transport/);
    expect(() =>
      renderShadowrocketProxy({
        name: 'US',
        type: 'vless',
        server: 'us.example.com',
        port: 443,
        uuid: 'id',
        encryption: 'unsupported',
      })
    ).toThrow(/field/);
  });

  it('normalizes separators in display names and keeps references consistent', async () => {
    const intermediate = await ProcessorService.renderOutput({ ...options, targetFormat: 'clash' });
    const source = yaml.load(intermediate.content);
    const original = source.proxies[0].name;
    const renamed = 'HK,with=separators';
    source.proxies[0].name = renamed;
    for (const group of source['proxy-groups'])
      group.proxies = group.proxies.map((member) => (member === original ? renamed : member));
    const output = renderShadowrocketConfig(source);
    expect(output).toContain('HK with separators = trojan');
    expect(output).not.toContain(renamed);
    expect(output).toContain('#proxy=');
    expect(output).not.toContain('fallback-dns-server = system');
    source.proxies[0]['dialer-proxy'] = source['proxy-groups'][0].name;
    expect(() => renderShadowrocketConfig(source)).toThrow();
  });

  it('shortens names consistently in the configuration and node feed while retaining multipliers', async () => {
    const original = '🇺🇲 [IPLC-移动优化 -美国-洛杉矶-VLESS] ✨ 2x';
    const raw = `trojan://test@us.example.com:443#${encodeURIComponent(original)}`;
    const output = await ProcessorService.renderOutput({ ...options, combinedNodeList: raw });
    const compact = '🇺🇸 IPLC-洛杉矶-VLESS 2x';
    expect(output.content).toContain(`${compact} = trojan`);
    expect(output.content).toContain(`OpenAI-US = select, ${compact}`);
    expect(output.content).toContain(`policy-select-name=${compact}`);
    expect(output.content.indexOf('OpenAI-US =')).toBeLessThan(
      output.content.indexOf('美国节点 =')
    );
    const feed = sortShadowrocketNodeList(raw, [], { compactNames: true });
    expect(feed.trim()).toBe(`trojan://test@us.example.com:443#${encodeURIComponent(compact)}`);
  });
});
