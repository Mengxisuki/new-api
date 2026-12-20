package middleware

import (
	"fmt"
	"maps"
	"slices"
	"sync"

	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/service/authz"
)

type accessTokenRuleKind int

const (
	// accessTokenRuleScope requires the token to carry scope.
	accessTokenRuleScope accessTokenRuleKind = iota + 1
	// accessTokenRuleAny accepts every valid scoped token; the handler applies
	// its own checks.
	accessTokenRuleAny
	// accessTokenRuleSession rejects every access token, legacy ones included.
	accessTokenRuleSession
)

type accessTokenRouteRule struct {
	kind  accessTokenRuleKind
	scope string
}

var (
	accessTokenAnyRule     = accessTokenRouteRule{kind: accessTokenRuleAny}
	accessTokenSessionRule = accessTokenRouteRule{kind: accessTokenRuleSession}
)

func accessTokenScopeRule(scope string) accessTokenRouteRule {
	return accessTokenRouteRule{kind: accessTokenRuleScope, scope: scope}
}

// accessTokenRouteRules declares the token rule of every dashboard route that
// is not guarded by RequirePermission, keyed by method and gin full path.
// Casbin-guarded routes declare themselves through
// DeclareAccessTokenPermissionRoute when they are registered.
var accessTokenRouteRules = map[string]accessTokenRouteRule{
	// 事件消费使用专用凭证；管理入口不对个人访问令牌开放。
	"GET /api/event-hub/stream":                            accessTokenSessionRule, // 专用事件鉴权，不接受PAT。
	"POST /api/event-hub/ack":                              accessTokenSessionRule,
	"GET /api/event-hub":                                   accessTokenSessionRule,
	"PUT /api/event-hub/settings":                          accessTokenSessionRule,
	"GET /api/event-hub/events":                            accessTokenSessionRule,
	"POST /api/event-hub/consumers":                        accessTokenSessionRule,
	"PUT /api/event-hub/consumers/:id":                     accessTokenSessionRule,
	"GET /api/event-hub/consumers/:id":                     accessTokenSessionRule,
	"POST /api/event-hub/consumers/:id/tokens":             accessTokenSessionRule,
	"DELETE /api/event-hub/consumers/:id/tokens/:token_id": accessTokenSessionRule,
	"POST /api/event-hub/consumers/:id/replay":             accessTokenSessionRule,
	// 挂帐授权与线下收款确认限网页登录；既有 PAT scope 不能隐式获得此能力。
	"GET /api/option/credit/accounts": accessTokenSessionRule,
	"PUT /api/option/credit/accounts": accessTokenSessionRule,
	"GET /api/option/credit/users":    accessTokenSessionRule,
	// 新挂帐支付与核销只开放会话，PAT 范围不代表得到这些资金操作能力。
	// 本人授信和全平台退款仅供登录会话，不向个人访问令牌开放。
	"GET /api/user/credit":                           accessTokenSessionRule,
	"GET /api/orders":                                accessTokenSessionRule,
	"POST /api/orders/refund":                        accessTokenSessionRule,
	"POST /api/user/credit/pay":                      accessTokenSessionRule,
	"POST /api/subscription/credit/pay":              accessTokenSessionRule,
	"POST /api/finance/credit/entries/:id/write-off": accessTokenSessionRule,
	"GET /api/finance/adjustments":                   accessTokenSessionRule,
	// 支出台账仅接受网页登录，不能因持有 finance scope 而向 PAT 开放。
	// 读写能力仍由路由上的 FinanceRead / FinanceWrite 独立验证。
	"GET /api/finance/expenses":                   accessTokenSessionRule,
	"GET /api/finance/expenses/:id/payment-image": accessTokenSessionRule, // 付款凭证与台账共用会话边界。
	"POST /api/finance/expenses":                  accessTokenSessionRule,
	"POST /api/finance/expenses/:id/consume":      accessTokenSessionRule,
	"PUT /api/finance/expenses/:id":               accessTokenSessionRule,
	"DELETE /api/finance/expenses/:id":            accessTokenSessionRule,
	// 财务读取与写入另由真实路由分别校验能力。
	"GET /api/finance/credit/accounts":            accessTokenSessionRule,
	"GET /api/finance/credit/entries":             accessTokenSessionRule,
	"POST /api/finance/credit/entries/:id/settle": accessTokenSessionRule,
	"GET /api/finance/overview":                   accessTokenSessionRule, // 全平台经营数据不对个人令牌开放。
	// 订阅周期沿用总览的会话限制，个人令牌不获得全平台周期读取能力。
	// 三条号池写路由还独立要求 Root，不能从会话声明推导写权限。
	"GET /api/finance/subscriptions":             accessTokenSessionRule,
	"POST /api/finance/pool-subscriptions":       accessTokenSessionRule,
	"PUT /api/finance/pool-subscriptions/:id":    accessTokenSessionRule,
	"DELETE /api/finance/pool-subscriptions/:id": accessTokenSessionRule,
	// 代充值只接受网页登录，PAT 不能读取账户凭据或执行资金动作。
	"GET /api/account-recharge/products":                                   accessTokenSessionRule,
	"POST /api/account-recharge/quote":                                     accessTokenSessionRule,
	"POST /api/account-recharge/orders":                                    accessTokenSessionRule,
	"GET /api/account-recharge/orders/self":                                accessTokenSessionRule,
	"GET /api/account-recharge/orders/:id":                                 accessTokenSessionRule,
	"POST /api/account-recharge/orders/:id/pay":                            accessTokenSessionRule,
	"POST /api/account-recharge/orders/:id/account-info":                   accessTokenSessionRule,
	"GET /api/account-recharge/operations/orders":                          accessTokenSessionRule,
	"GET /api/account-recharge/operations/orders/:id":                      accessTokenSessionRule,
	"POST /api/account-recharge/operations/orders/:id/action":              accessTokenSessionRule,
	"POST /api/account-recharge/operations/orders/:id/reveal-account-info": accessTokenSessionRule,
	"GET /api/account-recharge/admin/products":                             accessTokenSessionRule,
	"PUT /api/account-recharge/admin/products":                             accessTokenSessionRule,
	"POST /api/account-recharge/admin/orders/:id/refund":                   accessTokenSessionRule,

	// 挂靠读取复用个人资料范围，账号变更与原厂重置要求安全写入范围。
	"GET /api/hosting/status":                              accessTokenScopeRule("profile:read"), // 仅返回安全配置状态，不联网或暴露部署凭据。
	"GET /api/hosting/accounts":                            accessTokenScopeRule("profile:read"),
	"GET /api/hosting/accounts/:id":                        accessTokenScopeRule("profile:read"),
	"POST /api/hosting/accounts":                           accessTokenScopeRule("account_security:write"), // 创建只消费同会话已验证授权，不接收原厂凭据。
	"PATCH /api/hosting/accounts/:id":                      accessTokenScopeRule("account_security:write"),
	"DELETE /api/hosting/accounts/:id":                     accessTokenScopeRule("account_security:write"),
	"GET /api/hosting/accounts/:id/models":                 accessTokenScopeRule("profile:read"), // 账号目录只读不授予执行权限。
	"GET /api/hosting/accounts/:id/observation":            accessTokenScopeRule("profile:read"),
	"POST /api/hosting/accounts/:id/refresh-observation":   accessTokenScopeRule("account_security:write"),
	"POST /api/hosting/accounts/:id/test":                  accessTokenScopeRule("account_security:write"),
	"POST /api/hosting/accounts/:id/reset-credits/consume": accessTokenScopeRule("account_security:write"), // 原厂不可逆动作另需绑定 UUID 的证明。
	"GET /api/hosting/accounts/:id/reset-operations":       accessTokenScopeRule("profile:read"),
	"GET /api/hosting/reset-operations/:id":                accessTokenScopeRule("profile:read"), // 纯查询未知状态，不能再次消费。
	"POST /api/hosting/reset-operations/:id/resume":        accessTokenScopeRule("account_security:write"),
	"POST /api/hosting/authorizations":                     accessTokenScopeRule("account_security:write"),
	"GET /api/hosting/authorizations/:id":                  accessTokenScopeRule("account_security:write"),
	"POST /api/hosting/authorizations/:id/resume":          accessTokenScopeRule("account_security:write"), // 恢复写操作不能伪装为轮询 GET。
	"POST /api/hosting/authorizations/:id/callback":        accessTokenScopeRule("account_security:write"),
	"DELETE /api/hosting/authorizations/:id":               accessTokenScopeRule("account_security:write"),
	// 策略可引入钱包扣费，必须具备令牌写权限，不能只凭 profile:read 修改。
	"GET /api/hosting/tokens/:token_id/policy":    accessTokenScopeRule("api_key:read"),
	"PUT /api/hosting/tokens/:token_id/policy":    accessTokenScopeRule("api_key:write"),
	"DELETE /api/hosting/tokens/:token_id/policy": accessTokenScopeRule("api_key:write"), // 删除明确恢复该 Key 既有平台计费，不再继承全局来源。
	"GET /api/hosting/tokens/:token_id/models":    accessTokenScopeRule("api_key:read"),  // 目录必须先验证模型 Key 归属。
	// router/api-router.go: top level
	// 公告按网页会话识别分组，个人令牌仅能读取匿名公告。
	"GET /api/announcements": accessTokenSessionRule,
	// 确认版本写入网页登录账户，只接受面板登录会话。
	"POST /api/announcements/confirm":     accessTokenSessionRule,
	"GET /api/models":                     accessTokenScopeRule("profile:read"),
	"GET /api/status/test":                accessTokenScopeRule("log:read"),
	"GET /api/pricing":                    accessTokenAnyRule,
	"GET /api/perf-metrics/summary":       accessTokenAnyRule,
	"GET /api/perf-metrics/groups":        accessTokenAnyRule,
	"GET /api/perf-metrics":               accessTokenAnyRule,
	"GET /api/rankings":                   accessTokenAnyRule,
	"POST /api/oauth/state":               accessTokenSessionRule,
	"POST /api/oauth/email/bind/start":    accessTokenScopeRule("account_security:write"),
	"POST /api/oauth/email/bind/resend":   accessTokenScopeRule("account_security:write"),
	"POST /api/oauth/email/bind":          accessTokenScopeRule("account_security:write"),
	"POST /api/oauth/wechat/bind":         accessTokenScopeRule("account_security:write"),
	"POST /api/oauth/telegram/bind/start": accessTokenSessionRule,
	"GET /api/oauth/:provider":            accessTokenSessionRule,
	"GET /api/verify/methods":             accessTokenAnyRule,
	"POST /api/verify":                    accessTokenAnyRule,

	// router/api-router.go: /api/user (self)
	"GET /api/user/sessions":                       accessTokenSessionRule,
	"DELETE /api/user/sessions/:sid":               accessTokenSessionRule,
	"POST /api/user/sessions/revoke-others":        accessTokenSessionRule,
	"GET /api/user/self/groups":                    accessTokenScopeRule("profile:read"),
	"GET /api/user/self":                           accessTokenScopeRule("profile:read"),
	"GET /api/user/models":                         accessTokenScopeRule("profile:read"),
	"PUT /api/user/self":                           accessTokenScopeRule("profile:write"),
	"DELETE /api/user/self":                        accessTokenScopeRule("account_security:write"),
	"GET /api/user/access_tokens":                  accessTokenSessionRule,
	"GET /api/user/access_tokens/catalog":          accessTokenSessionRule,
	"GET /api/user/access_tokens/scopes":           accessTokenSessionRule,
	"POST /api/user/access_tokens":                 accessTokenSessionRule,
	"PATCH /api/user/access_tokens/:id":            accessTokenSessionRule,
	"DELETE /api/user/access_tokens/:id":           accessTokenSessionRule,
	"DELETE /api/user/access_tokens/legacy":        accessTokenSessionRule,
	"GET /api/user/passkey":                        accessTokenScopeRule("account_security:read"),
	"POST /api/user/passkey/register/begin":        accessTokenScopeRule("account_security:write"),
	"POST /api/user/passkey/register/finish":       accessTokenScopeRule("account_security:write"),
	"POST /api/user/passkey/verify/begin":          accessTokenAnyRule,
	"POST /api/user/passkey/verify/finish":         accessTokenAnyRule,
	"DELETE /api/user/passkey":                     accessTokenScopeRule("account_security:write"),
	"GET /api/user/aff":                            accessTokenScopeRule("wallet:read"),
	"GET /api/user/topup/info":                     accessTokenScopeRule("wallet:read"),
	"GET /api/user/topup/self":                     accessTokenScopeRule("wallet:read"),
	"POST /api/user/topup/retry":                   accessTokenScopeRule("wallet:write"),
	"POST /api/user/topup":                         accessTokenScopeRule("wallet:write"),
	"POST /api/user/pay":                           accessTokenScopeRule("wallet:write"),
	"POST /api/user/amount":                        accessTokenScopeRule("wallet:read"),
	"POST /api/user/stripe/pay":                    accessTokenScopeRule("wallet:write"),
	"POST /api/user/stripe/amount":                 accessTokenScopeRule("wallet:read"),
	"POST /api/user/creem/pay":                     accessTokenScopeRule("wallet:write"),
	"POST /api/user/waffo/amount":                  accessTokenScopeRule("wallet:read"),
	"POST /api/user/waffo/pay":                     accessTokenScopeRule("wallet:write"),
	"POST /api/user/waffo-pancake/amount":          accessTokenScopeRule("wallet:read"),
	"POST /api/user/waffo-pancake/pay":             accessTokenScopeRule("wallet:write"),
	"POST /api/user/aff_transfer":                  accessTokenScopeRule("wallet:write"),
	"GET /api/user/invoice-profile":                accessTokenScopeRule("profile:read"),
	"PUT /api/user/invoice-profile":                accessTokenScopeRule("profile:write"),
	"DELETE /api/user/invoice-profile":             accessTokenScopeRule("profile:write"),
	"GET /api/user/invoices":                       accessTokenScopeRule("wallet:read"),
	"GET /api/user/invoices/:id/file":              accessTokenScopeRule("wallet:read"),
	"POST /api/subscription/invoice-quote":         accessTokenScopeRule("wallet:read"),
	"PUT /api/user/setting":                        accessTokenScopeRule("profile:write"),
	"GET /api/user/2fa/status":                     accessTokenScopeRule("account_security:read"),
	"POST /api/user/2fa/setup":                     accessTokenScopeRule("account_security:write"),
	"POST /api/user/2fa/enable":                    accessTokenScopeRule("account_security:write"),
	"POST /api/user/2fa/disable":                   accessTokenScopeRule("account_security:write"),
	"POST /api/user/2fa/backup_codes":              accessTokenScopeRule("account_security:write"),
	"GET /api/user/checkin":                        accessTokenScopeRule("wallet:read"),
	"POST /api/user/checkin":                       accessTokenScopeRule("wallet:write"),
	"GET /api/user/oauth/bindings":                 accessTokenScopeRule("account_security:read"),
	"DELETE /api/user/oauth/bindings/:provider_id": accessTokenScopeRule("account_security:write"),

	// router/api-router.go: /api/user (admin)
	"GET /api/user/":                                   accessTokenScopeRule("user:read"),
	"GET /api/user/topup":                              accessTokenScopeRule("billing:read"),
	"POST /api/user/topup/complete":                    accessTokenScopeRule("billing:write"),
	"GET /api/user/search":                             accessTokenScopeRule("user:read"),
	"GET /api/user/:id/oauth/bindings":                 accessTokenScopeRule("user:read"),
	"DELETE /api/user/:id/oauth/bindings/:provider_id": accessTokenScopeRule("user:write"),
	"DELETE /api/user/:id/bindings/:binding_type":      accessTokenScopeRule("user:write"),
	"GET /api/user/:id":                                accessTokenScopeRule("user:read"),
	"POST /api/user/":                                  accessTokenScopeRule("user:write"),
	"POST /api/user/manage":                            accessTokenScopeRule("user:write"),
	"PUT /api/user/":                                   accessTokenScopeRule("user:write"),
	"DELETE /api/user/:id":                             accessTokenScopeRule("user:write"),
	"DELETE /api/user/:id/reset_passkey":               accessTokenScopeRule("user:write"),
	"GET /api/user/2fa/stats":                          accessTokenScopeRule("user:read"),
	"DELETE /api/user/:id/2fa":                         accessTokenScopeRule("user:write"),

	// router/api-router.go: /api/subscription
	"GET /api/subscription/plans":                                    accessTokenScopeRule("wallet:read"),
	"GET /api/subscription/self":                                     accessTokenScopeRule("wallet:read"),
	"POST /api/subscription/official/pay":                            accessTokenScopeRule("wallet:write"),
	"POST /api/subscription/epay/pay":                                accessTokenScopeRule("wallet:write"),
	"POST /api/subscription/stripe/pay":                              accessTokenScopeRule("wallet:write"),
	"POST /api/subscription/creem/pay":                               accessTokenScopeRule("wallet:write"),
	"POST /api/subscription/waffo-pancake/pay":                       accessTokenScopeRule("wallet:write"),
	"GET /api/subscription/admin/plans":                              accessTokenScopeRule("billing:read"),
	"POST /api/subscription/admin/plans":                             accessTokenScopeRule("billing:write"),
	"PUT /api/subscription/admin/plans/:id":                          accessTokenScopeRule("billing:write"),
	"PATCH /api/subscription/admin/plans/:id":                        accessTokenScopeRule("billing:write"),
	"POST /api/subscription/admin/bind":                              accessTokenScopeRule("billing:write"),
	"POST /api/subscription/admin/plans/:id/subscriptions/reset":     accessTokenScopeRule("billing:write"),
	"GET /api/subscription/admin/users/:id/subscriptions":            accessTokenScopeRule("billing:read"),
	"POST /api/subscription/admin/users/:id/subscriptions":           accessTokenScopeRule("billing:write"),
	"POST /api/subscription/admin/users/:id/subscriptions/reset":     accessTokenScopeRule("billing:write"),
	"POST /api/subscription/admin/user_subscriptions/:id/invalidate": accessTokenScopeRule("billing:write"),
	"DELETE /api/subscription/admin/user_subscriptions/:id":          accessTokenScopeRule("billing:write"),

	// router/api-router.go: /api/option
	"GET /api/option/":                 accessTokenScopeRule("option:read"),
	"GET /api/option/request_policy":   accessTokenScopeRule("option:read"),
	"PATCH /api/option/request_policy": accessTokenScopeRule("option:write"),
	"PUT /api/option/":                 accessTokenScopeRule("option:write"),
	// 采购图片写入沿用设置权限；RootAuth 仍要求超级管理员身份。
	"POST /api/option/logo":                                      accessTokenScopeRule("option:write"),
	"DELETE /api/option/logo":                                    accessTokenScopeRule("option:write"),
	"POST /api/option/procurement-wechat-qr":                     accessTokenScopeRule("option:write"),
	"DELETE /api/option/procurement-wechat-qr":                   accessTokenScopeRule("option:write"),
	"PUT /api/option/passkey/domains":                            accessTokenScopeRule("option:write"),
	"GET /api/option/model_pricing":                              accessTokenScopeRule("option:read"),
	"PATCH /api/option/model_pricing":                            accessTokenScopeRule("option:write"),
	"POST /api/option/model_pricing/convert":                     accessTokenScopeRule("option:read"),
	"POST /api/option/model_pricing/preview":                     accessTokenScopeRule("option:read"),
	"POST /api/option/payment_compliance":                        accessTokenSessionRule,
	"GET /api/option/channel_affinity_cache":                     accessTokenScopeRule("option:read"),
	"DELETE /api/option/channel_affinity_cache":                  accessTokenScopeRule("option:write"),
	"POST /api/option/rest_model_ratio":                          accessTokenScopeRule("option:write"),
	"GET /api/option/waffo-pancake/catalog":                      accessTokenScopeRule("option:read"),
	"POST /api/option/waffo-pancake/pair":                        accessTokenScopeRule("option:write"),
	"POST /api/option/waffo-pancake/save":                        accessTokenScopeRule("option:write"),
	"POST /api/option/waffo-pancake/subscription-product":        accessTokenScopeRule("option:write"),
	"GET /api/option/waffo-pancake/subscription-product-options": accessTokenScopeRule("option:read"),

	// router/api-router.go: /api/custom-oauth-provider, /api/ratio_sync
	"POST /api/custom-oauth-provider/discovery": accessTokenScopeRule("option:write"),
	"GET /api/custom-oauth-provider/":           accessTokenScopeRule("option:read"),
	"GET /api/custom-oauth-provider/:id":        accessTokenScopeRule("option:read"),
	"POST /api/custom-oauth-provider/":          accessTokenScopeRule("option:write"),
	"PUT /api/custom-oauth-provider/:id":        accessTokenScopeRule("option:write"),
	"DELETE /api/custom-oauth-provider/:id":     accessTokenScopeRule("option:write"),
	"GET /api/ratio_sync/channels":              accessTokenScopeRule("option:read"),
	"POST /api/ratio_sync/fetch":                accessTokenScopeRule("option:write"),

	// router/api-router.go: /api/performance, /api/system-task, /api/system-info
	"GET /api/performance/stats":                   accessTokenScopeRule("ops:read"),
	"DELETE /api/performance/disk_cache":           accessTokenScopeRule("ops:write"),
	"POST /api/performance/reset_stats":            accessTokenScopeRule("ops:write"),
	"POST /api/performance/gc":                     accessTokenScopeRule("ops:write"),
	"GET /api/performance/logs":                    accessTokenScopeRule("ops:read"),
	"DELETE /api/performance/logs":                 accessTokenScopeRule("ops:write"),
	"POST /api/system-task/model-probe":            accessTokenScopeRule("ops:write"), // 启动探测会创建任务并调用上游模型。
	"GET /api/system-task/:task_id/answers":        accessTokenScopeRule("ops:read"),  // 仅读取该次任务已保存的回答。
	"POST /api/system-task/log-cleanup":            accessTokenScopeRule("ops:write"),
	"GET /api/system-task/list":                    accessTokenScopeRule("ops:read"),
	"DELETE /api/system-task/history":              accessTokenScopeRule("ops:write"),
	"GET /api/system-task/current":                 accessTokenScopeRule("ops:read"),
	"GET /api/system-task/:task_id":                accessTokenScopeRule("ops:read"),
	"GET /api/system-info/instances":               accessTokenScopeRule("ops:read"),
	"DELETE /api/system-info/stale-instances":      accessTokenScopeRule("ops:write"),
	"DELETE /api/system-info/instances/:node_name": accessTokenScopeRule("ops:write"),

	// router/api-router.go: /api/plugin/task
	"GET /api/plugin/task":                           accessTokenScopeRule("plugin:read"),
	"POST /api/plugin/task":                          accessTokenScopeRule("plugin:write"),
	"PUT /api/plugin/task":                           accessTokenScopeRule("plugin:write"),
	"GET /api/plugin/task/runtime/status":            accessTokenScopeRule("plugin:read"),
	"GET /api/plugin/task/marketplace/sources":       accessTokenScopeRule("plugin:read"),
	"PUT /api/plugin/task/marketplace/sources":       accessTokenScopeRule("plugin:write"),
	"GET /api/plugin/task/:key":                      accessTokenScopeRule("plugin:read"),
	"GET /api/plugin/task/:key/icon":                 accessTokenScopeRule("plugin:read"),
	"GET /api/plugin/task/:key/versions":             accessTokenScopeRule("plugin:read"),
	"POST /api/plugin/task/:key/activate":            accessTokenScopeRule("plugin:write"),
	"POST /api/plugin/task/:key/status":              accessTokenScopeRule("plugin:write"),
	"POST /api/plugin/task/:key/dryrun":              accessTokenScopeRule("plugin:write"),
	"DELETE /api/plugin/task/:key/versions/:version": accessTokenScopeRule("plugin:write"),

	// router/channel-router.go: the key route is RootAuth, not Casbin-guarded.
	"POST /api/channel/:id/key": accessTokenScopeRule(service.AccessTokenScopeOf(authz.ChannelSecretView)),

	// router/authz-router.go
	"GET /api/authz/catalog": accessTokenScopeRule("user:read"),

	// router/api-router.go: /api/token
	// 桌面授权确认等同签发长期凭据，只接受网页会话；令牌注销自己不需要额外 scope。
	"GET /api/desktop/authorize":  accessTokenSessionRule,
	"POST /api/desktop/authorize": accessTokenSessionRule,
	"DELETE /api/desktop/token":   accessTokenAnyRule,
	"GET /api/token/":             accessTokenScopeRule("api_key:read"),
	"GET /api/token/search":       accessTokenScopeRule("api_key:read"),
	"GET /api/token/auto-groups":  accessTokenScopeRule("api_key:read"),
	"GET /api/token/:id":          accessTokenScopeRule("api_key:read"),
	"POST /api/token/:id/key":     accessTokenScopeRule("api_key:reveal"),
	"POST /api/token/":            accessTokenScopeRule("api_key:write"),
	"PUT /api/token/":             accessTokenScopeRule("api_key:write"),
	"DELETE /api/token/:id":       accessTokenScopeRule("api_key:write"),
	"POST /api/token/batch":       accessTokenScopeRule("api_key:write"),
	"POST /api/token/batch/keys":  accessTokenScopeRule("api_key:reveal"),

	// router/api-router.go: /api/redemption
	"GET /api/redemption/":           accessTokenScopeRule("redemption:read"),
	"GET /api/redemption/search":     accessTokenScopeRule("redemption:read"),
	"GET /api/redemption/:id":        accessTokenScopeRule("redemption:read"),
	"POST /api/redemption/":          accessTokenScopeRule("redemption:write"),
	"POST /api/redemption/batch":     accessTokenScopeRule("redemption:write"),
	"PUT /api/redemption/":           accessTokenScopeRule("redemption:write"),
	"DELETE /api/redemption/invalid": accessTokenScopeRule("redemption:write"),
	"DELETE /api/redemption/:id":     accessTokenScopeRule("redemption:write"),

	// router/api-router.go: /api/audit, /api/log, /api/data
	"GET /api/audit/self":                       accessTokenScopeRule("usage:read"),
	"GET /api/log/":                             accessTokenScopeRule("log:read"),
	"GET /api/log/stat":                         accessTokenScopeRule("log:read"),
	"GET /api/log/self/stat":                    accessTokenScopeRule("usage:read"),
	"GET /api/log/channel_affinity_usage_cache": accessTokenScopeRule("log:read"),
	"GET /api/log/search":                       accessTokenScopeRule("log:read"),
	"GET /api/log/self":                         accessTokenScopeRule("usage:read"),
	"GET /api/log/self/search":                  accessTokenScopeRule("usage:read"),
	"GET /api/log/export":                       accessTokenScopeRule("log:read"),
	"GET /api/log/self/export":                  accessTokenScopeRule("usage:read"),
	"GET /api/data/":                            accessTokenScopeRule("log:read"),
	"GET /api/data/users":                       accessTokenScopeRule("log:read"),
	"GET /api/data/self":                        accessTokenScopeRule("usage:read"),
	"GET /api/data/flow":                        accessTokenScopeRule("log:read"),
	"GET /api/data/flow/self":                   accessTokenScopeRule("usage:read"),

	// router/api-router.go: /api/group, /api/prefill_group
	"GET /api/group/":               accessTokenScopeRule("group:read"),
	"GET /api/prefill_group/":       accessTokenScopeRule("group:read"),
	"POST /api/prefill_group/":      accessTokenScopeRule("group:write"),
	"PUT /api/prefill_group/":       accessTokenScopeRule("group:write"),
	"DELETE /api/prefill_group/:id": accessTokenScopeRule("group:write"),

	// router/api-router.go: /api/mj, /api/task
	"GET /api/mj/self":                 accessTokenScopeRule("usage:read"),
	"GET /api/mj/":                     accessTokenScopeRule("log:read"),
	"GET /api/task/self":               accessTokenScopeRule("usage:read"),
	"GET /api/task":                    accessTokenScopeRule("log:read"),
	"GET /api/task/:task_id/artifacts": accessTokenScopeRule("usage:read"),

	// router/api-router.go: /api/vendors, /api/models (admin)
	"POST /api/vendors/operations/preview":  accessTokenScopeRule("model:read"),
	"POST /api/vendors/operations":          accessTokenScopeRule("model:write"),
	"GET /api/vendors/":                     accessTokenScopeRule("model:read"),
	"GET /api/vendors/search":               accessTokenScopeRule("model:read"),
	"GET /api/vendors/:id":                  accessTokenScopeRule("model:read"),
	"POST /api/vendors/":                    accessTokenScopeRule("model:write"),
	"PUT /api/vendors/":                     accessTokenScopeRule("model:write"),
	"DELETE /api/vendors/:id":               accessTokenScopeRule("model:write"),
	"GET /api/models/sync_upstream/preview": accessTokenScopeRule("model:read"),
	"POST /api/models/sync_upstream":        accessTokenScopeRule("model:write"),
	"POST /api/models/delete":               accessTokenScopeRule("model:write"),
	"GET /api/models/missing":               accessTokenScopeRule("model:read"),
	"GET /api/models/":                      accessTokenScopeRule("model:read"),
	"GET /api/models/search":                accessTokenScopeRule("model:read"),
	"GET /api/models/:id":                   accessTokenScopeRule("model:read"),
	"POST /api/models/":                     accessTokenScopeRule("model:write"),
	"PUT /api/models/":                      accessTokenScopeRule("model:write"),
	"DELETE /api/models/:id":                accessTokenScopeRule("model:write"),

	// router/api-router.go: /api/deployments
	"GET /api/deployments/settings":                     accessTokenScopeRule("deployment:read"),
	"POST /api/deployments/settings/test-connection":    accessTokenScopeRule("deployment:write"),
	"GET /api/deployments/":                             accessTokenScopeRule("deployment:read"),
	"GET /api/deployments/search":                       accessTokenScopeRule("deployment:read"),
	"POST /api/deployments/test-connection":             accessTokenScopeRule("deployment:write"),
	"GET /api/deployments/hardware-types":               accessTokenScopeRule("deployment:read"),
	"GET /api/deployments/locations":                    accessTokenScopeRule("deployment:read"),
	"GET /api/deployments/available-replicas":           accessTokenScopeRule("deployment:read"),
	"POST /api/deployments/price-estimation":            accessTokenScopeRule("deployment:read"),
	"GET /api/deployments/check-name":                   accessTokenScopeRule("deployment:read"),
	"POST /api/deployments/":                            accessTokenScopeRule("deployment:write"),
	"GET /api/deployments/:id":                          accessTokenScopeRule("deployment:read"),
	"GET /api/deployments/:id/logs":                     accessTokenScopeRule("deployment:read"),
	"GET /api/deployments/:id/containers":               accessTokenScopeRule("deployment:read"),
	"GET /api/deployments/:id/containers/:container_id": accessTokenScopeRule("deployment:read"),
	"PUT /api/deployments/:id":                          accessTokenScopeRule("deployment:write"),
	"PUT /api/deployments/:id/name":                     accessTokenScopeRule("deployment:write"),
	"POST /api/deployments/:id/extend":                  accessTokenScopeRule("deployment:write"),
	"DELETE /api/deployments/:id":                       accessTokenScopeRule("deployment:write"),

	// router/relay-router.go
	"POST /pg/chat/completions": accessTokenSessionRule,
}

var (
	permissionRouteRulesMu sync.RWMutex
	permissionRouteRules   = map[string]accessTokenRouteRule{}
)

// DeclareAccessTokenPermissionRoute records that the Casbin permission guarding
// a route is also the token scope it requires. It runs while routes are
// registered and panics on conflicting declarations.
func DeclareAccessTokenPermissionRoute(method, fullPath string, permission authz.Permission) {
	key := method + " " + fullPath
	rule := accessTokenScopeRule(service.AccessTokenScopeOf(permission))
	if _, ok := accessTokenRouteRules[key]; ok {
		panic(fmt.Sprintf("access token route %s is declared twice", key))
	}
	permissionRouteRulesMu.Lock()
	defer permissionRouteRulesMu.Unlock()
	if existing, ok := permissionRouteRules[key]; ok && existing != rule {
		panic(fmt.Sprintf("access token route %s is declared with %s and %s", key, existing.scope, rule.scope))
	}
	permissionRouteRules[key] = rule
}

// AccessTokenRouteRule returns the rule for "METHOD /full/path".
func AccessTokenRouteRule(key string) (accessTokenRouteRule, bool) {
	if rule, ok := accessTokenRouteRules[key]; ok {
		return rule, true
	}
	permissionRouteRulesMu.RLock()
	defer permissionRouteRulesMu.RUnlock()
	rule, ok := permissionRouteRules[key]
	return rule, ok
}

// AccessTokenRouteRuleKeys lists every declared route key, sorted.
func AccessTokenRouteRuleKeys() []string {
	permissionRouteRulesMu.RLock()
	keys := slices.Collect(maps.Keys(permissionRouteRules))
	permissionRouteRulesMu.RUnlock()
	keys = slices.AppendSeq(keys, maps.Keys(accessTokenRouteRules))
	slices.Sort(keys)
	return keys
}

// Scope returns the token scope the rule requires, or "" for any/session rules.
func (rule accessTokenRouteRule) Scope() string {
	return rule.scope
}

// Kind names the rule category: "scope", "any" or "session".
func (rule accessTokenRouteRule) Kind() string {
	switch rule.kind {
	case accessTokenRuleScope:
		return "scope"
	case accessTokenRuleAny:
		return "any"
	case accessTokenRuleSession:
		return "session"
	}
	return ""
}
