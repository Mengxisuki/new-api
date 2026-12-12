package router

import (
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/service/authz"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// accessTokenExemptRoutes are /api routes that never reach dashboard
// authentication, so a personal access token has no rule to satisfy there.
var accessTokenExemptRoutes = []string{
	// 内部核验使用独立请求断言，不接受控制台 PAT 范围替代。
	"POST /api/internal/hosting/verify-request",
	// Anonymous pages and setup.
	"GET /api/setup",
	"POST /api/setup",
	"GET /api/status",
	// 采购二维码是首页公开资源，不进入控制台个人令牌认证。
	"GET /api/status/procurement-wechat-qr",
	// 站点徽标同属公开资源，上传和删除仍走设置写权限。
	"GET /api/status/logo",
	"GET /api/uptime/status",
	"GET /api/notice",
	"GET /api/user-agreement",
	"GET /api/privacy-policy",
	"GET /api/about",
	"GET /api/home_page_content",
	"GET /api/ratio_config",
	"GET /api/user/groups",

	// Anonymous account entry points.
	"GET /api/verification",
	"GET /api/reset_password",
	"POST /api/user/reset",
	"POST /api/user/register",
	"GET /api/user/login/encryption-key",
	"POST /api/user/login",
	"POST /api/user/login/2fa",
	// 桌面端凭一次性 code 与 PKCE verifier 换取令牌，请求时尚无任何控制台凭据。
	"POST /api/desktop/token",
	"POST /api/user/login/verify",
	"POST /api/user/login/passkey/begin",
	"POST /api/user/login/passkey/finish",
	"POST /api/user/passkey/login/begin",
	"POST /api/user/passkey/login/finish",
	"GET /api/oauth/wechat",
	"GET /api/oauth/telegram/login",
	"GET /api/oauth/telegram/bind/:flow_token",

	// Browser session cookie endpoints.
	"POST /api/user/auth/refresh",
	"POST /api/user/auth/logout",

	// 官方通知与既有支付回调相同，由签名和订单归属验证而非个人令牌保护。
	"POST /api/user/alipay/notify/:channel_id",
	"POST /api/user/wechat-pay/notify/:channel_id",
	// Payment callbacks.
	// 代充值网关回调由真实签名与冻结订单核对，不接受 PAT 认证替代。
	"GET /api/account-recharge/epay/notify",
	"POST /api/account-recharge/epay/notify",
	"POST /api/stripe/webhook",
	"POST /api/creem/webhook",
	"POST /api/waffo/webhook",
	"POST /api/waffo-pancake/webhook/:env",
	"GET /api/user/epay/notify",
	"POST /api/user/epay/notify",
	"GET /api/subscription/epay/notify",
	"POST /api/subscription/epay/notify",
	"GET /api/subscription/epay/return",
	"POST /api/subscription/epay/return",

	// API key authentication (TokenAuthReadOnly).
	"GET /api/usage/token/",
	"GET /api/log/token",
}

// accessTokenHelperRoutes are declared through handlePermissionRoute outside
// channelPermissionRoutes.
var accessTokenHelperRoutes = map[string]authz.Permission{
	"GET /api/task_plugin_options": authz.TaskPluginBind,
	"GET /api/audit":               authz.AuditRead,
}

func newAccessTokenScopeTestEngine(t *testing.T) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	// A permission route that is also in the static table panics here.
	require.NotPanics(t, func() {
		SetApiRouter(engine)
		SetDashboardRouter(engine)
		SetRelayRouter(engine)
		SetTaskPluginProtocolRouter(engine)
		SetVideoRouter(engine)
		SetTaskRouter(engine)
	})
	return engine
}

func TestAccessTokenRouteRulesCoverEveryDashboardRoute(t *testing.T) {
	engine := newAccessTokenScopeTestEngine(t)
	exempt := map[string]bool{}
	for _, key := range accessTokenExemptRoutes {
		exempt[key] = true
	}
	registered := map[string]bool{}
	panel := map[string]bool{}
	for _, route := range engine.Routes() {
		if !strings.HasPrefix(route.Path, "/api/") && !strings.HasPrefix(route.Path, "/pg/") {
			continue
		}
		key := route.Method + " " + route.Path
		registered[key] = true
		if !exempt[key] {
			panel[key] = true
		}
	}
	for _, key := range accessTokenExemptRoutes {
		assert.True(t, registered[key], "exempt route %s is no longer registered", key)
	}

	declared := map[string]int{}
	for _, key := range middleware.AccessTokenRouteRuleKeys() {
		declared[key]++
	}
	for key := range panel {
		assert.Equal(t, 1, declared[key], "panel route %s must be declared exactly once", key)
	}
	for key := range declared {
		assert.True(t, panel[key], "declared route %s is not a registered panel route", key)
	}

	permissionRoutes := map[string]authz.Permission{}
	for _, route := range channelPermissionRoutes {
		permissionRoutes[route.method+" "+joinPaths("/api/channel", route.path)] = route.permission
	}
	for key, permission := range accessTokenHelperRoutes {
		permissionRoutes[key] = permission
	}
	for key, permission := range permissionRoutes {
		rule, ok := middleware.AccessTokenRouteRule(key)
		require.True(t, ok, key)
		assert.Equal(t, "scope", rule.Kind(), key)
		assert.Equal(t, service.AccessTokenScopeOf(permission), rule.Scope(), key)
	}
}

// 通用路由覆盖测试只检查声明数量，探测还需区分执行与查看的权限。
// 声明按 Gin 的路由模板匹配，回答路径中的任务编号保留为参数。
func TestModelProbeAccessTokenScopes(t *testing.T) {
	for key, scope := range map[string]string{
		// 只读令牌不能触发会消耗上游配额的任务。
		"POST /api/system-task/model-probe": "ops:write",
		// 查看回答沿用系统任务详情的读取权限。
		"GET /api/system-task/:task_id/answers": "ops:read",
	} {
		rule, ok := middleware.AccessTokenRouteRule(key)
		require.True(t, ok, key) // 区分遗漏声明和声明了错误范围两种失败。
		assert.Equal(t, scope, rule.Scope(), key)
	}
}

func TestAccessTokenCatalogCoversEveryPermission(t *testing.T) {
	catalog := service.AccessTokenCatalog(1, common.RoleRootUser)
	scopes := map[string]bool{}
	resources := map[string]int{}
	for _, group := range catalog {
		for _, resource := range group.Resources {
			resources[resource.Resource]++
			for _, action := range resource.Actions {
				scopes[resource.Resource+":"+action.Action] = true
			}
		}
	}
	for _, permission := range authz.AllPermissions() {
		assert.True(t, scopes[service.AccessTokenScopeOf(permission)], "root catalog lacks %s", service.AccessTokenScopeOf(permission))
	}
	for resource, count := range resources {
		assert.Equal(t, 1, count, "resource %s appears in more than one catalog entry", resource)
	}
}

// 采购图片与站点徽标只读入口公开；上传和删除继续经过超级管理员认证。
// 与通用设置相同，个人访问令牌还须携带 option:write，不能缺省放行。
// 本测试使用真实路由和中间件，不直接调用控制器绕过权限边界。
// 进程级配置在结束后完整恢复，因此此测试不与其他配置测试并行。
func TestProcurementQRCodeRouteAccessContract(t *testing.T) {
	engine := newAccessTokenScopeTestEngine(t)
	// 独立空配置保证公开 GET 返回未配置的 404，而非认证失败。
	common.OptionMapRWMutex.Lock()
	// 保留整个映射，避免清理时丢失测试前已有的其他设置。
	previous := common.OptionMap
	common.OptionMap = map[string]string{}
	common.OptionMapRWMutex.Unlock()
	// 在发送请求前注册清理，断言失败也不会留下替换后的状态。
	t.Cleanup(func() {
		common.OptionMapRWMutex.Lock()
		common.OptionMap = previous
		common.OptionMapRWMutex.Unlock()
	})
	// 两种图片共享权限边界，参数化路径避免复制整份全局配置 fixture。
	for _, imagePath := range []string{"procurement-wechat-qr", "logo"} {
		t.Run(imagePath, func(t *testing.T) {
			publicPath := "/api/status/" + imagePath
			// 先确认路由真实存在，避免未注册路由的默认 404 伪装成公开读取成功。
			registered := false
			for _, route := range engine.Routes() {
				if route.Method == http.MethodGet && route.Path == publicPath {
					registered = true
					break
				}
			}
			require.True(t, registered, publicPath)
			// 空图片路径仍是公开资源，匿名请求不应被重定向到登录流程。
			response := httptest.NewRecorder()
			engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, publicPath, nil))
			assert.Equal(t, http.StatusNotFound, response.Code)
			for _, method := range []string{http.MethodPost, http.MethodDelete} {
				writePath := "/api/option/" + imagePath
				// 先验证声明完整，再验证真实匿名写请求被拒绝。
				rule, declared := middleware.AccessTokenRouteRule(method + " " + writePath)
				require.True(t, declared, method)
				assert.Equal(t, "scope", rule.Kind())
				// 写接口必须要求写范围，不能误用只读权限。
				assert.Equal(t, "option:write", rule.Scope())
				response := httptest.NewRecorder()
				// 匿名写请求应在文件解析或删除之前由现有认证中间件拒绝。
				engine.ServeHTTP(response, httptest.NewRequest(method, writePath, nil))
				assert.Equal(t, http.StatusUnauthorized, response.Code)
			}
		})
	}
}

func TestAccessTokenVerificationScopesAreAllListed(t *testing.T) {
	files, err := filepath.Glob("../service/*.go")
	require.NoError(t, err)
	fileSet := token.NewFileSet()
	var scopes []string
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(fileSet, file, nil, 0)
		require.NoError(t, err)
		for _, declaration := range parsed.Decls {
			general, ok := declaration.(*ast.GenDecl)
			if !ok || general.Tok != token.CONST {
				continue
			}
			for _, spec := range general.Specs {
				value := spec.(*ast.ValueSpec)
				for i, name := range value.Names {
					if !strings.HasPrefix(name.Name, "VerificationScope") || i >= len(value.Values) {
						continue
					}
					literal, ok := value.Values[i].(*ast.BasicLit)
					require.True(t, ok, name.Name)
					scope, err := strconv.Unquote(literal.Value)
					require.NoError(t, err)
					scopes = append(scopes, scope)
				}
			}
		}
	}
	require.NotEmpty(t, scopes)
	for _, scope := range scopes {
		_, listed := service.AccessTokenVerificationScope(scope)
		assert.True(t, listed, "verification scope %s has no access token rule", scope)
	}
}

// 余额支付路径必须真实移除，不能只靠前端隐藏按钮。
// 未认证请求仍应得到路由不存在，而不是进入可恢复的余额扣款处理器。
// 此断言不依赖用户、支付配置或数据库，因此能独立保护接口边界。
func TestSubscriptionBalancePurchaseRouteIsRemoved(t *testing.T) {
	engine := newAccessTokenScopeTestEngine(t)
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/subscription/balance/pay", strings.NewReader(`{"plan_id":1}`)))
	assert.Equal(t, http.StatusNotFound, response.Code)
}

// 挂靠配置状态属于已登录用户控制台，不能作为匿名部署探测端点。
// 全局来源路由和对应 PAT 声明都必须移除，避免旧客户端继续写用户默认。
// 这里使用正式路由注册，防止只测试手工拼装的中间件而遗漏实际配置。
// 具体 Key 的读写范围保持原权限，状态只要求 profile:read。
func TestHostingKeyPolicyRouteContract(t *testing.T) {
	engine := newAccessTokenScopeTestEngine(t)
	rule, declared := middleware.AccessTokenRouteRule("GET /api/hosting/status")
	require.True(t, declared)
	assert.Equal(t, "profile:read", rule.Scope()) // 配置查询不需要修改账户的权限。
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/hosting/status", nil))
	assert.Equal(t, http.StatusUnauthorized, response.Code) // 状态端点不能泄露给匿名访问者。
	// 已移除接口应直接不存在，不能继续进入认证后的旧处理路径。
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		_, declared := middleware.AccessTokenRouteRule(method + " /api/hosting/policy")
		assert.False(t, declared) // 删除路由后不能残留可误用的旧 PAT 声明。
		response := httptest.NewRecorder()
		engine.ServeHTTP(response, httptest.NewRequest(method, "/api/hosting/policy", nil))
		assert.Equal(t, http.StatusNotFound, response.Code) // 后端真实移除，不只在页面上隐藏入口。
	}
}

// 支出台账只接受网页登录，持有财务 scope 的 PAT 也不能访问。
// 通用覆盖测试只检查声明数量，此处额外锁定会话规则，防止误改为 scope。
// 真实路由注册同时检查声明冲突，不为测试构造另一套权限配置。
// 请求均保持匿名且不传业务数据，不应触发支出登记或消耗写入。
func TestFinanceExpenseRoutesRequireBrowserSession(t *testing.T) {
	engine := newAccessTokenScopeTestEngine(t)
	// 遍历真实路由，参数化路径须与 Gin 的 FullPath 保持一致。
	count := 0
	for _, route := range engine.Routes() {
		if route.Path != "/api/finance/expenses" && !strings.HasPrefix(route.Path, "/api/finance/expenses/") {
			continue
		}
		count++
		// 仅会话声明不能附带可被个人令牌授予的权限范围。
		rule, ok := middleware.AccessTokenRouteRule(route.Method + " " + route.Path)
		require.True(t, ok, route.Method+" "+route.Path)
		assert.Equal(t, "session", rule.Kind())
		assert.Empty(t, rule.Scope())
		// 匿名请求必须在进入数据库读写前拒绝，不能由空库错误代替鉴权。
		response := httptest.NewRecorder()
		engine.ServeHTTP(response, httptest.NewRequest(route.Method, strings.ReplaceAll(route.Path, ":id", "1"), nil))
		assert.Equal(t, http.StatusUnauthorized, response.Code)
	}
	// 防止接口全部漏注册导致循环空跑，覆盖台账和付款图片读取、登记、余额消耗，以及 Root 修改与删除。
	assert.Equal(t, 6, count)
}

// 代充值的每个控制台入口都明确拒绝 PAT，不能遗漏后退到默认规则。
// 支付通知是唯一例外，已经在签名回调测试中覆盖收款边界。
func TestRechargeRoutesRequireBrowserSession(t *testing.T) {
	engine := newAccessTokenScopeTestEngine(t)
	for _, route := range engine.Routes() {
		if !strings.HasPrefix(route.Path, "/api/account-recharge/") || strings.HasSuffix(route.Path, "/epay/notify") {
			continue
		}
		rule, ok := middleware.AccessTokenRouteRule(route.Method + " " + route.Path)
		require.True(t, ok)
		assert.Equal(t, "session", rule.Kind())
	}
	scope, listed := service.AccessTokenVerificationScope(service.VerificationScopeRecharge)
	assert.True(t, listed)
	assert.Empty(t, scope)
}
