/**
 * MiSub Core Processing Service
 * Handles the logic of: Profile Resolving -> Node Fetching -> Transformation Pipeline -> Response Rendering
 */

import { generateCombinedNodeList } from './subscription-service.js';
import { transformBuiltinSubscription } from '../modules/subscription/transformer-factory.js';
import {
    renderClashFromIniTemplate,
    renderSingboxFromIniTemplate,
    renderSurgeFromIniTemplate,
    renderLoonFromIniTemplate,
    renderQuanxFromIniTemplate,
    renderEgernFromIniTemplate,
} from '../modules/subscription/template-pipeline.js';
import { getBuiltinTemplate } from '../modules/subscription/builtin-template-registry.js';
import { fetchTransformTemplate } from '../modules/subscription/transform-template-cache.js';
import { resolveRuleTemplateSource } from '../modules/rule-template-handler.js';
import { base64EncodeUtf8 } from '../modules/utils.js';
import yaml from 'js-yaml';
import { urlsToClashProxies } from '../utils/url-to-clash.js';
import { resolveSafeDnsConfig } from '../modules/subscription/safe-dns.js';
import { applyAiFailClosedConfig } from '../modules/subscription/ai-fail-closed.js';
import { applyMihomoChainProxyToClashConfig } from '../modules/subscription/mihomo-chain-proxy.js';
import { guardClashPolicyConfig } from '../modules/subscription/policy-guard.js';
import { parseRoutingRule } from '../modules/subscription/rule-syntax.js';
import { adaptShadowrocketYaml } from '../modules/subscription/client-profile.js';
import { renderShadowrocketConfig } from '../modules/subscription/render-shadowrocket.js';
import {
    loadShadowrocketRuleBundle,
    SHADOWROCKET_RULE_BUNDLE_HEADER,
    usesShadowrocketRuleBundle,
} from '../modules/subscription/shadowrocket-rule-bundle.js';

function getTemplateExtension(templateUrl) {
    const raw = typeof templateUrl === 'string' ? templateUrl.trim() : '';
    if (!raw) return '';

    try {
        const parsed = new URL(raw);
        return parsed.pathname.split('/').pop()?.split('.').pop()?.toLowerCase() || '';
    } catch {
        const cleanPath = raw.split('#')[0].split('?')[0];
        return cleanPath.split('/').pop()?.split('.').pop()?.toLowerCase() || '';
    }
}

export function isIniTemplateSource(templateSource, builtinTemplateEntry = null) {
    if (builtinTemplateEntry?.format === 'ini') return true;
    if (templateSource?.kind === 'custom') return true;
    return getTemplateExtension(templateSource?.value) === 'ini';
}

function stripInternalProxyFields(proxy) {
    if (!proxy || typeof proxy !== 'object') return proxy;
    const { metadata, ...publicProxy } = proxy;
    return publicProxy;
}

function deduplicateProxyNames(proxies) {
    const seen = new Map();
    proxies.forEach((proxy) => {
        if (!proxy?.name) return;
        const originalName = proxy.name;
        const count = seen.get(originalName) || 0;
        seen.set(originalName, count + 1);
        if (count > 0) {
            proxy.name = `${originalName} ${count + 1}`;
        }
    });
}

export function isClashYamlProfileTemplate(templateText) {
    if (typeof templateText !== 'string' || templateText.trim() === '') return false;

    try {
        const parsed = yaml.load(templateText);
        return Boolean(
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            Array.isArray(parsed['proxy-groups']) &&
            Array.isArray(parsed.rules)
        );
    } catch {
        return false;
    }
}

/**
 * Extract the MiSub-only YAML chain declaration and normalize it to the unified model.
 *
 * Example:
 * x-misub-chain-proxy:
 *   entry-group: 🔗 链式前置
 *   landing-group: 🔗 链式落地
 *   clone-prefix: "🔗 链式落地|"
 */
function normalizeYamlChainConfigs(config) {
    const rawDeclaration = config['x-misub-chain-proxy'];
    delete config['x-misub-chain-proxy'];

    let declarations = [];
    if (Array.isArray(rawDeclaration)) {
        declarations = rawDeclaration;
    } else if (rawDeclaration && typeof rawDeclaration === 'object') {
        declarations = [rawDeclaration];
    }

    return declarations
        .filter(
            (declaration) =>
                declaration && typeof declaration === 'object' && !Array.isArray(declaration)
        )
        .map((declaration) => ({
            ...declaration,
            // Long names are the documented YAML form; short names mirror the unified model.
            group: declaration.group ?? declaration['landing-group'],
            entry: declaration.entry ?? declaration['entry-group'],
            prefix: declaration.prefix ?? declaration['clone-prefix'],
        }));
}

export function renderClashYamlProfileTemplate(templateText, nodeList, options = {}) {
    const config = yaml.load(templateText);
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return '';
    }

    const nodeUrls = String(nodeList || '')
        .split(/\r?\n+/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
    const proxies = urlsToClashProxies(nodeUrls, options).map(stripInternalProxyFields);
    if (options.strictPolicies && proxies.length !== nodeUrls.length) {
        throw new Error('A node could not be converted to the requested full configuration');
    }
    deduplicateProxyNames(proxies);

    const chainConfigs = normalizeYamlChainConfigs(config);
    config.proxies = proxies;
    if (chainConfigs.length > 0) {
        applyMihomoChainProxyToClashConfig(config, {
            chainConfigs,
            enableDialerProxy: Boolean(options.isMeta),
        });
    }

    if (options.strictPolicies) {
        guardClashPolicyConfig(config, (config.rules || []).map(parseRoutingRule));
    }

    const outputConfig = {
        ...config,
        'allow-lan': false,
        'bind-address': '127.0.0.1',
        ipv6: false,
        'external-controller': '127.0.0.1:9090',
        dns: resolveSafeDnsConfig(config.dns, {
            mode: options.dnsMode,
            proxyGroup: '🌐 DNS 出口',
        }),
        proxies: config.proxies,
    };
    applyAiFailClosedConfig(outputConfig, options);
    if (options.clientProfile === 'windows-mihomo') outputConfig['find-process-mode'] = 'always';
    if (options.clientProfile === 'shadowrocket') {
        const excluded = adaptShadowrocketYaml(outputConfig);
        options.onDiagnostics?.({ runtime: excluded });
    }
    return yaml.dump(outputConfig, {
        indent: 2,
        lineWidth: -1,
        noRefs: true,
        quotingType: '"',
        forceQuotes: false,
    });
}

export class ProcessorService {
    /**
     * Generate nodes based on target format and configuration
     * @param {Object} context
     * @param {Object} config
     * @param {Object} params
     */
    static async processNodes(context, config, params) {
        const {
            userAgent,
            targetMisubs,
            prependedContent,
            generationSettings,
            isDebugToken,
            shouldSkipCertVerify,
        } = params;

        // 1. Fetch and combine nodes
        const combinedNodeList = await generateCombinedNodeList(
            context,
            { ...config, enableAccessLog: false },
            userAgent,
            targetMisubs,
            prependedContent,
            generationSettings,
            isDebugToken,
            shouldSkipCertVerify
        );

        return combinedNodeList;
    }

    /**
     * Render the combined node list into the final format
     * @param {Object} options
     */
    static async renderOutput(options) {
        const {
            targetFormat,
            combinedNodeList,
            subName,
            config,
            builtinOptions = {},
            templateSource = { kind: 'none', value: '' },
            managedConfigUrl,
            storageAdapter,
            userInfoHeader,
            ruleBundleContext,
        } = options || {};

        if (targetFormat === 'shadowrocket') {
            const intermediate = await ProcessorService.renderOutput({
                ...options,
                targetFormat: 'clash',
                builtinOptions: {
                    ...builtinOptions,
                    clientProfile: 'shadowrocket',
                    strictPolicies: true,
                },
            });
            const ruleBundle = intermediate.shadowrocketRuleBundle
                ? await loadShadowrocketRuleBundle(ruleBundleContext)
                : undefined;
            let content = renderShadowrocketConfig(yaml.load(intermediate.content), {
                ...builtinOptions,
                ruleBundle: ruleBundle?.rules,
            });
            const headers = { ...intermediate.headers };
            if (intermediate.shadowrocketRuleBundle) {
                const applied = content.includes(`\n${SHADOWROCKET_RULE_BUNDLE_HEADER}\n`)
                    ? ruleBundle
                    : undefined;
                const diagnostics = {
                    'X-MiSub-Shadowrocket-Rules': applied ? 'aggregated' : 'local-fallback',
                    'X-MiSub-Shadowrocket-Rules-Version': applied?.version ?? 'none',
                    'X-MiSub-Shadowrocket-Rules-Source': applied?.source ?? 'local-fallback',
                    'X-MiSub-Shadowrocket-Rules-Checked-At': applied?.checkedAt
                        ? new Date(applied.checkedAt).toISOString()
                        : 'unknown',
                };
                Object.assign(headers, diagnostics);
                const comments = Object.entries(diagnostics).map(([name, value]) => `# ${name}: ${value}`);
                content = content.replace('\n', `\n${comments.join('\n')}\n`);
            }
            return {
                content,
                contentType: 'text/plain; charset=utf-8',
                fileName: `${String(subName || 'MiSub-Shadowrocket').replace(/\.conf$/i, '')}.conf`,
                headers,
            };
        }

        // Check for Base64 (simplest case)
        if (targetFormat === 'base64') {
            return {
                content: base64EncodeUtf8(combinedNodeList),
                contentType: 'text/plain; charset=utf-8',
                headers: userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {},
            };
        }

        // Handle built-in generation with optional templates
        const builtinProxyContent = transformBuiltinSubscription(combinedNodeList, targetFormat, {
            ...builtinOptions,
            managedConfigUrl,
        });

        if (!builtinProxyContent) {
            if (builtinOptions.strictPolicies)
                throw new Error('Full configuration generator is unavailable');
            // Fallback to raw Base64 if generator fails
            return {
                content: base64EncodeUtf8(combinedNodeList),
                contentType: 'text/plain; charset=utf-8',
                headers: userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {},
            };
        }

        let finalContent = builtinProxyContent;
        let contentType = 'text/plain; charset=utf-8';
        let shadowrocketRuleBundle = false;
        const headers = userInfoHeader ? { 'Subscription-Userinfo': userInfoHeader } : {};

        const shouldApplyTemplate = !builtinOptions.hiddifyCompatible;
        const builtinTemplateEntry =
            shouldApplyTemplate && templateSource.kind === 'builtin'
                ? getBuiltinTemplate(templateSource.value)
                : null;
        const customTemplateEntry =
            shouldApplyTemplate && templateSource.kind === 'custom'
                ? await resolveRuleTemplateSource(storageAdapter, templateSource)
                : null;
        const remoteTemplateUrl =
            shouldApplyTemplate && templateSource.kind === 'remote' ? templateSource.value : '';
        if (
            shouldApplyTemplate &&
            ['builtin', 'custom'].includes(templateSource.kind) &&
            !builtinTemplateEntry &&
            !customTemplateEntry
        ) {
            throw new Error('Requested configuration template is missing or disabled');
        }

        if (builtinTemplateEntry || customTemplateEntry || remoteTemplateUrl) {
            const templateText =
                builtinTemplateEntry?.content ||
                customTemplateEntry?.content ||
                (await fetchTransformTemplate(storageAdapter, remoteTemplateUrl));
            const isIniTemplate = isIniTemplateSource(
                templateSource,
                builtinTemplateEntry || customTemplateEntry
            );

            if (!templateText?.trim()) throw new Error('Requested configuration template is empty');

            if (templateText && isIniTemplate) {
                shadowrocketRuleBundle = Boolean(
                    customTemplateEntry &&
                    builtinOptions.clientProfile === 'shadowrocket' &&
                    usesShadowrocketRuleBundle(templateText)
                );
                const renderParams = {
                    nodeList: combinedNodeList,
                    fileName: subName,
                    targetFormat,
                    ruleLevel: builtinOptions.ruleLevel,
                    interval: config.UpdateInterval || 86400,
                    managedConfigUrl,
                    skipCertVerify: builtinOptions.skipCertVerify,
                    enableUdp: builtinOptions.enableUdp,
                    isMeta: builtinOptions.isMeta,
                    strictPolicies: builtinOptions.strictPolicies,
                    clientProfile: builtinOptions.clientProfile,
                    onDiagnostics: (diagnostics) => {
                        headers['X-MiSub-Config-Diagnostics'] = JSON.stringify({
                            policyWarnings: diagnostics.policies?.length || 0,
                            excludedWindowsRules: diagnostics.rules?.length || 0,
                            excludedRuntimeFields: diagnostics.runtime || [],
                        });
                    },
                    customDnsOverride: builtinOptions.customDnsOverride || '',
                    dnsMode: builtinOptions.dnsMode || 'clean',
                    isChinaClient: builtinOptions.isChinaClient,
                };

                switch (targetFormat) {
                    case 'clash':
                        finalContent = renderClashFromIniTemplate(templateText, renderParams);
                        contentType = 'application/x-yaml; charset=utf-8';
                        break;
                    case 'singbox':
                    case 'sing-box':
                        finalContent = renderSingboxFromIniTemplate(templateText, renderParams);
                        contentType = 'application/json; charset=utf-8';
                        break;
                    case 'surge':
                    case 'surge&ver=4':
                        finalContent = renderSurgeFromIniTemplate(templateText, renderParams);
                        break;
                    case 'loon':
                        finalContent = renderLoonFromIniTemplate(templateText, renderParams);
                        break;
                    case 'quanx':
                        finalContent = renderQuanxFromIniTemplate(templateText, renderParams);
                        break;
                    case 'egern':
                        finalContent = renderEgernFromIniTemplate(templateText, renderParams);
                        contentType = 'application/x-yaml; charset=utf-8';
                        break;
                }
            } else if (
                templateText &&
                targetFormat === 'clash' &&
                isClashYamlProfileTemplate(templateText)
            ) {
                finalContent = renderClashYamlProfileTemplate(
                    templateText,
                    combinedNodeList,
                    builtinOptions
                );
                contentType = 'application/x-yaml; charset=utf-8';
                headers['X-MiSub-Template-Mode'] = 'clash-yaml-profile';
            } else {
                throw new Error('Configuration template is incompatible with the requested target');
            }
        }

        // Set proper content type for built-in formats if not set by template
        if (targetFormat === 'clash' && builtinOptions.strictPolicies) {
            const checked = yaml.load(finalContent);
            if (!Array.isArray(checked?.rules) || !Array.isArray(checked?.['proxy-groups'])) {
                throw new Error('Full configuration is missing policies or rules');
            }
            applyAiFailClosedConfig(checked, builtinOptions);
            const policyDiagnostics = guardClashPolicyConfig(
                checked,
                checked.rules.map(parseRoutingRule)
            );
            const diagnostics = JSON.parse(headers['X-MiSub-Config-Diagnostics'] || '{}');
            diagnostics.policyWarnings =
                (diagnostics.policyWarnings || 0) + policyDiagnostics.length;
            if (builtinOptions.clientProfile === 'windows-mihomo')
                checked['find-process-mode'] = 'always';
            if (builtinOptions.clientProfile === 'shadowrocket') {
                diagnostics.excludedRuntimeFields = [
                    ...new Set([
                        ...(diagnostics.excludedRuntimeFields || []),
                        ...adaptShadowrocketYaml(checked),
                    ]),
                ];
            }
            headers['X-MiSub-Config-Diagnostics'] = JSON.stringify(diagnostics);
            finalContent = yaml.dump(checked, { lineWidth: -1, noRefs: true });
        }
        if (contentType === 'text/plain; charset=utf-8') {
            if (targetFormat === 'clash' || targetFormat === 'egern')
                contentType = 'application/x-yaml; charset=utf-8';
            else if (targetFormat === 'singbox' || targetFormat === 'sing-box')
                contentType = 'application/json; charset=utf-8';
        }

        return {
            content: finalContent,
            contentType,
            headers,
            ...(shadowrocketRuleBundle && { shadowrocketRuleBundle }),
        };
    }
}
