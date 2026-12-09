package controller

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// 测试使用固定的回环回调与 verifier；challenge 按 S256 由 verifier 推导。
const (
	desktopTestRedirect = "http://127.0.0.1:53682/callback"
	desktopTestVerifier = "acorn-test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz"
)

func desktopTestChallenge(verifier string) string {
	digest := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

// newDesktopAuthorizeTestRouter 与生产路由保持同样的完整路径，使 PAT 路由声明按原样生效。
func newDesktopAuthorizeTestRouter() *gin.Engine {
	router := newAccessTokenTestRouter()
	desktop := router.Group("/api/desktop")
	desktop.GET("/authorize", middleware.UserAuth(), GetDesktopAuthorization)
	desktop.POST("/authorize", middleware.UserAuth(), DesktopAuthorize)
	desktop.POST("/token", ExchangeDesktopToken)
	desktop.DELETE("/token", middleware.UserAuth(), RevokeDesktopToken)
	return router
}

func desktopAuthorizeBody(redirect, challenge, method, device string, expiresAt int64) string {
	return fmt.Sprintf(`{"redirect_uri":%q,"code_challenge":%q,"code_challenge_method":%q,"device_name":%q,"expires_at":%d}`, redirect, challenge, method, device, expiresAt)
}

func desktopTokenBody(code, verifier, redirect string) string {
	return fmt.Sprintf(`{"code":%q,"code_verifier":%q,"redirect_uri":%q}`, code, verifier, redirect)
}

// authorizeDesktop 走完网页侧授权：读取固定权限 → 二次验证 → 确认，返回一次性 code。
func authorizeDesktop(t *testing.T, router http.Handler, browser string, proof func() string, expiresAt int64) string {
	t.Helper()
	response := accessTokenRequest(router, "POST", "/api/desktop/authorize", browser, proof(), desktopAuthorizeBody(desktopTestRedirect, desktopTestChallenge(desktopTestVerifier), "S256", "MacBook", expiresAt))
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	var body struct {
		Data struct {
			Code string `json:"code"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(response.Body.Bytes(), &body))
	require.NotEmpty(t, body.Data.Code)
	return body.Data.Code
}

func TestDesktopAuthorizationIssuesScopedTokenOnce(t *testing.T) {
	user, _ := setupAccessTokenAudit(t)
	require.NoError(t, model.DB.Model(user).Update("role", common.RoleCommonUser).Error)
	router := newDesktopAuthorizeTestRouter()
	identity, browser := createAccessTokenTestSession(t, user.Id, "desktop-session")

	// 授权页读取的是服务端固定权限，普通用户可以完整授予。
	response := accessTokenRequest(router, "GET", "/api/desktop/authorize", browser, "", "")
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	var grant struct {
		Data struct {
			Scopes    []string `json:"scopes"`
			ExpiresAt int64    `json:"expires_at"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(response.Body.Bytes(), &grant))
	assert.Equal(t, []string{"api_key:read", "api_key:reveal", "api_key:write", "profile:read", "usage:read"}, grant.Data.Scopes)
	assert.InDelta(t, time.Now().Unix()+desktopTokenMaxLifetimeSecs, grant.Data.ExpiresAt, 5)
	expiresAt := grant.Data.ExpiresAt
	proof := func() string { return issueAccessTokenGenerateProof(t, identity, expiresAt, grant.Data.Scopes...) }

	// 没有二次验证不能签发授权 code。
	response = accessTokenRequest(router, "POST", "/api/desktop/authorize", browser, "", desktopAuthorizeBody(desktopTestRedirect, desktopTestChallenge(desktopTestVerifier), "S256", "MacBook", expiresAt))
	assert.Equal(t, http.StatusForbidden, response.Code)
	assert.Contains(t, response.Body.String(), `"code":"SECURITY_PROOF_REQUIRED"`)

	// verifier 错误会作废 code，之后即使给出正确 verifier 也不能再换取。
	code := authorizeDesktop(t, router, browser, proof, expiresAt)
	response = accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier+"x", desktopTestRedirect))
	assert.Contains(t, response.Body.String(), `"code":"DESKTOP_AUTHORIZATION_INVALID"`)
	response = accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier, desktopTestRedirect))
	assert.Contains(t, response.Body.String(), `"code":"DESKTOP_AUTHORIZATION_INVALID"`)

	// 回调地址必须与授权时一致。
	code = authorizeDesktop(t, router, browser, proof, expiresAt)
	response = accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier, "http://127.0.0.1:53683/callback"))
	assert.Contains(t, response.Body.String(), `"code":"DESKTOP_AUTHORIZATION_INVALID"`)

	// 正常换取：返回只出现一次的 PAT 明文，范围与到期时间来自授权记录。
	code = authorizeDesktop(t, router, browser, proof, expiresAt)
	response = accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier, desktopTestRedirect))
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	var issued struct {
		Data struct {
			Token     string   `json:"token"`
			ExpiresAt int64    `json:"expires_at"`
			Scopes    []string `json:"scopes"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(response.Body.Bytes(), &issued))
	raw := issued.Data.Token
	require.True(t, strings.HasPrefix(raw, model.AccessTokenPrefix))
	assert.Equal(t, expiresAt, issued.Data.ExpiresAt)
	assert.Equal(t, grant.Data.Scopes, issued.Data.Scopes)
	tokens, err := model.ListUserAccessTokens(user.Id)
	require.NoError(t, err)
	require.Len(t, tokens, 1)
	assert.Equal(t, "Acorn · MacBook", tokens[0].Name)

	// 同一 code 重放被拒绝，且不会多签发令牌。
	response = accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier, desktopTestRedirect))
	assert.Contains(t, response.Body.String(), `"code":"DESKTOP_AUTHORIZATION_INVALID"`)
	tokens, err = model.ListUserAccessTokens(user.Id)
	require.NoError(t, err)
	assert.Len(t, tokens, 1)

	// 桌面令牌可读取资料，但不能反过来授权新的桌面端。
	assert.Equal(t, http.StatusOK, accessTokenRequest(router, "GET", "/api/user/self", raw, "", "").Code)
	response = accessTokenRequest(router, "GET", "/api/desktop/authorize", raw, "", "")
	assert.Equal(t, http.StatusForbidden, response.Code)

	// 审计记录签发事件，但不包含令牌、code 或 verifier 明文。
	var history []model.AuditLog
	require.NoError(t, model.LOG_DB.Find(&history).Error)
	encoded, err := common.Marshal(history)
	require.NoError(t, err)
	assert.Contains(t, string(encoded), `"client":"desktop"`)
	for _, secret := range []string{raw, code, desktopTestVerifier} {
		assert.NotContains(t, string(encoded), secret)
	}

	// 网页会话不能调用“令牌注销自己”；令牌注销后立即失效。
	response = accessTokenRequest(router, "DELETE", "/api/desktop/token", browser, "", "")
	assert.Equal(t, http.StatusForbidden, response.Code)
	assert.Contains(t, response.Body.String(), `"code":"ACCESS_TOKEN_REQUIRED"`)
	response = accessTokenRequest(router, "DELETE", "/api/desktop/token", raw, "", "")
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	tokens, err = model.ListUserAccessTokens(user.Id)
	require.NoError(t, err)
	assert.Empty(t, tokens)
	assert.Equal(t, http.StatusUnauthorized, accessTokenRequest(router, "GET", "/api/user/self", raw, "", "").Code)
}

func TestDesktopAuthorizationCodeExpiresAndStopsForDisabledUsers(t *testing.T) {
	user, _ := setupAccessTokenAudit(t)
	router := newDesktopAuthorizeTestRouter()
	identity, browser := createAccessTokenTestSession(t, user.Id, "desktop-expiry-session")
	expiresAt := time.Now().Unix() + desktopTokenMaxLifetimeSecs
	proof := func() string {
		return issueAccessTokenGenerateProof(t, identity, expiresAt, desktopClientScopes...)
	}

	// 超过一次性 code 有效期后不能换取。
	code := authorizeDesktop(t, router, browser, proof, expiresAt)
	require.NoError(t, model.DB.Model(&model.AuthFlow{}).Where("purpose = ?", model.AuthFlowPurposeDesktopAuthorize).Update("expires_at", time.Now().Add(-time.Second)).Error)
	response := accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier, desktopTestRedirect))
	assert.Contains(t, response.Body.String(), `"code":"DESKTOP_AUTHORIZATION_INVALID"`)

	// 授权后账号被禁用，换取同样失败，不签发任何令牌。
	code = authorizeDesktop(t, router, browser, proof, expiresAt)
	require.NoError(t, model.DB.Model(user).Update("status", common.UserStatusDisabled).Error)
	response = accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier, desktopTestRedirect))
	assert.Contains(t, response.Body.String(), `"code":"DESKTOP_AUTHORIZATION_INVALID"`)
	tokens, err := model.ListUserAccessTokens(user.Id)
	require.NoError(t, err)
	assert.Empty(t, tokens)
}

func TestDesktopAuthorizeRejectsUnsafeRequestsBeforeConsumingProof(t *testing.T) {
	user, _ := setupAccessTokenAudit(t)
	router := newDesktopAuthorizeTestRouter()
	identity, browser := createAccessTokenTestSession(t, user.Id, "desktop-reject-session")
	now := time.Now().Unix()
	expiresAt := now + desktopTokenMaxLifetimeSecs
	challenge := desktopTestChallenge(desktopTestVerifier)
	for _, test := range []struct {
		name, body, code string
		proofExpiry      int64
	}{
		{"https redirect", desktopAuthorizeBody("https://127.0.0.1:53682/callback", challenge, "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"localhost name", desktopAuthorizeBody("http://localhost:53682/callback", challenge, "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"remote host", desktopAuthorizeBody("http://192.0.2.1:53682/callback", challenge, "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"missing port", desktopAuthorizeBody("http://127.0.0.1/callback", challenge, "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"privileged port", desktopAuthorizeBody("http://127.0.0.1:80/callback", challenge, "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"query string", desktopAuthorizeBody("http://127.0.0.1:53682/callback?next=x", challenge, "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"user info", desktopAuthorizeBody("http://a@127.0.0.1:53682/callback", challenge, "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"plain method", desktopAuthorizeBody(desktopTestRedirect, challenge, "plain", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"short challenge", desktopAuthorizeBody(desktopTestRedirect, "abc", "S256", "Mac", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"blank device", desktopAuthorizeBody(desktopTestRedirect, challenge, "S256", "  ", expiresAt), "DESKTOP_AUTHORIZE_INVALID", expiresAt},
		{"never expires", desktopAuthorizeBody(desktopTestRedirect, challenge, "S256", "Mac", 0), "ACCESS_TOKEN_EXPIRY_INVALID", 0},
		{"longer than default", desktopAuthorizeBody(desktopTestRedirect, challenge, "S256", "Mac", expiresAt+3600), "ACCESS_TOKEN_EXPIRY_INVALID", expiresAt + 3600},
	} {
		t.Run(test.name, func(t *testing.T) {
			proof := issueAccessTokenGenerateProof(t, identity, test.proofExpiry, desktopClientScopes...)
			response := accessTokenRequest(router, "POST", "/api/desktop/authorize", browser, proof, test.body)
			assert.Equal(t, http.StatusBadRequest, response.Code)
			assert.Contains(t, response.Body.String(), `"code":"`+test.code+`"`)
			var consumed int64
			require.NoError(t, model.DB.Model(&model.AuthFlow{}).Where("consumed_at IS NOT NULL").Count(&consumed).Error)
			assert.Zero(t, consumed, "a rejected request must not spend the verification")
		})
	}
	var codes int64
	require.NoError(t, model.DB.Model(&model.AuthFlow{}).Where("purpose = ?", model.AuthFlowPurposeDesktopAuthorize).Count(&codes).Error)
	assert.Zero(t, codes)
}

// 三库矩阵：一次性 code 的原子消费与 PAT 签发依赖真实数据库的事务、行锁与唯一约束语义。
// 同一个 code 并发换取时必须恰好成功一次，且只留下一枚令牌。
func TestDesktopTokenExchangeDatabaseMatrix(t *testing.T) {
	for _, dialect := range []struct{ kind, env string }{{"sqlite", ""}, {"mysql", "TEST_MYSQL_DSN"}, {"postgres", "TEST_POSTGRES_DSN"}} {
		t.Run(dialect.kind, func(t *testing.T) {
			if dialect.env != "" && os.Getenv(dialect.env) == "" {
				t.Skip("set " + dialect.env)
			}
			db := modelManagementDB(t, dialect.kind, os.Getenv(dialect.env))
			require.NoError(t, db.AutoMigrate(&model.AuthFlow{}, &model.UserAccessToken{}))
			user := &model.User{Username: "desktop-matrix", Password: "placeholder", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", AuthVersion: 1, AffCode: "desktop-matrix"}
			require.NoError(t, db.Create(user).Error)
			expiresAt := time.Now().Unix() + 2*60*60
			payload, err := common.Marshal(desktopAuthorizePayload{
				RedirectURI:   desktopTestRedirect,
				CodeChallenge: desktopTestChallenge(desktopTestVerifier),
				DeviceName:    "Matrix",
				Scopes:        desktopClientScopes,
				ExpiresAt:     expiresAt,
			})
			require.NoError(t, err)
			code, _, err := model.CreateAuthFlow(model.AuthFlowCreate{
				Purpose:   model.AuthFlowPurposeDesktopAuthorize,
				UserId:    user.Id,
				SessionId: "matrix-session",
				Payload:   string(payload),
				ExpiresAt: time.Now().Add(time.Minute),
			})
			require.NoError(t, err)

			router := gin.New()
			router.POST("/api/desktop/token", ExchangeDesktopToken)
			statuses := make([]int, 4)
			bodies := make([]string, len(statuses))
			var wg sync.WaitGroup
			for i := range statuses {
				wg.Go(func() {
					response := accessTokenRequest(router, "POST", "/api/desktop/token", "", "", desktopTokenBody(code, desktopTestVerifier, desktopTestRedirect))
					statuses[i], bodies[i] = response.Code, response.Body.String()
				})
			}
			wg.Wait()
			succeeded := 0
			for i, body := range bodies {
				if statuses[i] == http.StatusOK && strings.Contains(body, `"success":true`) {
					succeeded++
					continue
				}
				assert.Contains(t, body, `"code":"DESKTOP_AUTHORIZATION_INVALID"`)
			}
			assert.Equal(t, 1, succeeded, "a desktop code must be exchanged exactly once")

			tokens, err := model.ListUserAccessTokens(user.Id)
			require.NoError(t, err)
			require.Len(t, tokens, 1)
			assert.Equal(t, "Acorn · Matrix", tokens[0].Name)
			assert.Equal(t, expiresAt, tokens[0].ExpiresAt)
			assert.Equal(t, desktopClientScopes, tokens[0].GetScopes())
		})
	}
}
