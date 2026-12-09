package controller

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

// 桌面客户端（Acorn）通过系统浏览器 + 回环地址 + PKCE 授权（RFC 8252 / RFC 7636）：
// 网页会话完成二次验证后签发一次性 code，桌面端凭 code_verifier 换取限定范围的 PAT。
// 整个流程不新增会话机制，凭据仍是既有 user_access_tokens，用户可在网页随时撤销。

const (
	// desktopAuthorizeFlowTTL 是一次性 code 的有效期；只覆盖浏览器跳回本机的短暂窗口。
	desktopAuthorizeFlowTTL = 5 * time.Minute
	// desktopTokenMaxLifetimeSecs 与网页默认 PAT 有效期一致，桌面端到期后需重新授权。
	desktopTokenMaxLifetimeSecs = int64(service.AccessTokenDefaultExpiryDays) * 24 * 60 * 60
	// desktopTokenNamePrefix 让用户在“个人访问令牌”列表中识别桌面端签发的令牌。
	desktopTokenNamePrefix  = "Acorn · "
	desktopDeviceNameMaxLen = 40
	desktopRedirectMaxLen   = 200
)

// desktopClientScopes 是桌面端唯一允许申请的权限集合，服务端固定，不接受客户端自选：
// 读取资料与模型、查看/创建 API Key 以配置各工具、读取本人用量。
var desktopClientScopes = []string{"api_key:read", "api_key:reveal", "api_key:write", "profile:read", "usage:read"}

// PKCE S256 的 challenge 固定 43 位 base64url；verifier 按 RFC 7636 为 43–128 位非保留字符。
var (
	desktopCodeChallengePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	desktopCodeVerifierPattern  = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)
)

type desktopAuthorizeRequest struct {
	RedirectURI         string `json:"redirect_uri"`
	CodeChallenge       string `json:"code_challenge"`
	CodeChallengeMethod string `json:"code_challenge_method"`
	DeviceName          string `json:"device_name"`
	ExpiresAt           int64  `json:"expires_at"`
}

// desktopAuthorizePayload 随 auth_flows 保存在服务端，客户端只持有 code 本身。
type desktopAuthorizePayload struct {
	RedirectURI   string   `json:"redirect_uri"`
	CodeChallenge string   `json:"code_challenge"`
	DeviceName    string   `json:"device_name"`
	Scopes        []string `json:"scopes"`
	ExpiresAt     int64    `json:"expires_at"`
}

type desktopTokenRequest struct {
	Code         string `json:"code"`
	CodeVerifier string `json:"code_verifier"`
	RedirectURI  string `json:"redirect_uri"`
}

// isDesktopLoopbackRedirect 只接受 http://127.0.0.1:<端口>/<路径>：
// RFC 8252 §8.3 建议使用回环 IP 字面量，避免 localhost 被解析到非本机地址；
// 禁止用户信息、查询串和片段，防止把 code 拼接到攻击者可控的位置。
func isDesktopLoopbackRedirect(raw string) bool {
	if raw == "" || len(raw) > desktopRedirectMaxLen {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "http" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Opaque != "" {
		return false
	}
	if parsed.Hostname() != "127.0.0.1" {
		return false
	}
	port, err := strconv.Atoi(parsed.Port())
	return err == nil && port >= 1024 && port <= 65535
}

// issueUserAccessToken 生成并保存一枚 PAT，返回只出现这一次的明文。
// 网页创建与桌面授权共用此实现，保证令牌格式、摘要存储和数量上限一致。
func issueUserAccessToken(userID int, name string, scopes []string, expiresAt int64) (string, *model.UserAccessToken, error) {
	suffix, err := common.GenerateRandomCharsKey(43)
	if err != nil {
		return "", nil, err
	}
	raw := model.AccessTokenPrefix + suffix
	token := &model.UserAccessToken{
		Name:      name,
		TokenHash: model.AccessTokenFingerprint(raw),
		TokenHint: model.AccessTokenHint(raw),
		ExpiresAt: expiresAt,
		CreatedAt: common.GetTimestamp(),
	}
	if err := token.SetScopes(scopes); err != nil {
		return "", nil, err
	}
	if err := model.CreateUserAccessToken(userID, token, service.AccessTokenMaxPerUser); err != nil {
		return "", nil, err
	}
	return raw, token, nil
}

// writeAccessTokenIssueError 把签发失败映射为稳定错误码；数量上限需要用户先在网页清理旧令牌。
func writeAccessTokenIssueError(c *gin.Context, err error) {
	if errors.Is(err, model.ErrAccessTokenLimit) {
		writeAccessTokenError(c, http.StatusBadRequest, "ACCESS_TOKEN_LIMIT", "You can create at most {{count}} access tokens", map[string]any{"count": service.AccessTokenMaxPerUser})
		return
	}
	writeSecurityOperationError(c, err)
}

// GetDesktopAuthorization 返回授权页需要展示并据此申请二次验证的固定权限与到期时间。
// 授权页必须使用这里的值构造证明上下文，确认时服务端按同一份数据校验。
func GetDesktopAuthorization(c *gin.Context) {
	identity, ok := requireBrowserSession(c)
	if !ok {
		return
	}
	scopes, err := service.NormalizeAccessTokenScopes(identity.UserID, c.GetInt("role"), desktopClientScopes)
	if err != nil {
		writeAccessTokenError(c, http.StatusForbidden, "ACCESS_TOKEN_SCOPE_FORBIDDEN", "You cannot grant one or more of these permissions.")
		return
	}
	common.ApiSuccess(c, gin.H{
		"scopes":     scopes,
		"expires_at": common.GetTimestamp() + desktopTokenMaxLifetimeSecs,
	})
}

// DesktopAuthorize 在网页会话中确认授权：先完整校验请求，再消费二次验证证明，
// 最后把 PKCE challenge 与回调地址写入一次性 auth_flow，返回给浏览器跳回本机的 code。
func DesktopAuthorize(c *gin.Context) {
	identity, ok := requireBrowserSession(c)
	if !ok {
		return
	}
	var req desktopAuthorizeRequest
	if err := common.DecodeJson(c.Request.Body, &req); err != nil {
		writeAccessTokenError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid request body.")
		return
	}
	if !isDesktopLoopbackRedirect(req.RedirectURI) || req.CodeChallengeMethod != "S256" || !desktopCodeChallengePattern.MatchString(req.CodeChallenge) {
		writeAccessTokenError(c, http.StatusBadRequest, "DESKTOP_AUTHORIZE_INVALID", "This desktop sign-in request is invalid. Start sign-in again from the desktop app.")
		return
	}
	deviceName, ok := normalizeAccessTokenName(req.DeviceName)
	if !ok || len([]rune(deviceName)) > desktopDeviceNameMaxLen {
		writeAccessTokenError(c, http.StatusBadRequest, "DESKTOP_AUTHORIZE_INVALID", "This desktop sign-in request is invalid. Start sign-in again from the desktop app.")
		return
	}
	// 到期时间由授权页从 GET 接口取得；这里只允许在最短一小时与默认上限之间，防止被改成永不过期。
	now := common.GetTimestamp()
	if req.ExpiresAt < now+accessTokenMinLifetimeSecs || req.ExpiresAt > now+desktopTokenMaxLifetimeSecs {
		writeAccessTokenError(c, http.StatusBadRequest, "ACCESS_TOKEN_EXPIRY_INVALID", "Access token expiry must be at least one hour from now.")
		return
	}
	scopes, err := service.NormalizeAccessTokenScopes(identity.UserID, c.GetInt("role"), desktopClientScopes)
	if err != nil {
		writeAccessTokenError(c, http.StatusForbidden, "ACCESS_TOKEN_SCOPE_FORBIDDEN", "You cannot grant one or more of these permissions.")
		return
	}
	// 与网页创建 PAT 共用同一证明范围：授权桌面端等同于签发一枚长期凭据。
	proofContext, err := common.Marshal(service.AccessTokenGenerateContext{Scopes: scopes, ExpiresAt: req.ExpiresAt})
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	if middleware.RequireSecurityProof(c, service.VerificationOperation{Scope: service.VerificationScopeAccessTokenGenerate, Context: proofContext}) == nil {
		return
	}
	payload, err := common.Marshal(desktopAuthorizePayload{
		RedirectURI:   req.RedirectURI,
		CodeChallenge: req.CodeChallenge,
		DeviceName:    deviceName,
		Scopes:        scopes,
		ExpiresAt:     req.ExpiresAt,
	})
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	code, _, err := model.CreateAuthFlow(model.AuthFlowCreate{
		Purpose:   model.AuthFlowPurposeDesktopAuthorize,
		UserId:    identity.UserID,
		SessionId: identity.SessionID,
		Payload:   string(payload),
		ExpiresAt: time.Now().Add(desktopAuthorizeFlowTTL),
	})
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	common.ApiSuccess(c, gin.H{"code": code})
}

// ExchangeDesktopToken 是桌面端的匿名换取入口。code 先原子消费再校验 PKCE：
// 任何不匹配都会让该 code 作废，攻击者截获 code 也无法在没有 verifier 时反复尝试。
func ExchangeDesktopToken(c *gin.Context) {
	var req desktopTokenRequest
	if err := common.DecodeJson(c.Request.Body, &req); err != nil {
		writeAccessTokenError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid request body.")
		return
	}
	// 统一的失败响应不区分“不存在 / 已使用 / 已过期 / verifier 错误”，避免泄露 code 状态。
	reject := func() {
		writeAccessTokenError(c, http.StatusBadRequest, "DESKTOP_AUTHORIZATION_INVALID", "This desktop sign-in has expired or was already used. Start sign-in again from the desktop app.")
	}
	if req.Code == "" || !desktopCodeVerifierPattern.MatchString(req.CodeVerifier) {
		reject()
		return
	}
	flow, err := model.ConsumeAuthFlow(req.Code, model.AuthFlowMatch{Purpose: model.AuthFlowPurposeDesktopAuthorize})
	if err != nil {
		if errors.Is(err, model.ErrAuthFlowInvalid) || errors.Is(err, model.ErrAuthFlowExpired) || errors.Is(err, model.ErrAuthFlowConsumed) {
			reject()
			return
		}
		writeSecurityOperationError(c, err)
		return
	}
	var payload desktopAuthorizePayload
	if err := common.UnmarshalJsonStr(flow.Payload, &payload); err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	digest := sha256.Sum256([]byte(req.CodeVerifier))
	challenge := base64.RawURLEncoding.EncodeToString(digest[:])
	if subtle.ConstantTimeCompare([]byte(challenge), []byte(payload.CodeChallenge)) != 1 || req.RedirectURI != payload.RedirectURI {
		reject()
		return
	}
	// 授权与换取之间账号可能被禁用或删除，此时不能再签发新凭据。
	user, err := model.GetUserById(flow.UserId, false)
	if err != nil || user.Status != common.UserStatusEnabled {
		reject()
		return
	}
	raw, token, err := issueUserAccessToken(user.Id, desktopTokenNamePrefix+payload.DeviceName, payload.Scopes, payload.ExpiresAt)
	if err != nil {
		writeAccessTokenIssueError(c, err)
		return
	}
	params := map[string]any{
		"token_id":   token.Id,
		"name":       token.Name,
		"scopes":     payload.Scopes,
		"expires_at": token.ExpiresAt,
		"token_ref":  token.TokenHash,
		"client":     "desktop",
	}
	model.RecordOperationAuditLog(user.Id, user.Role, auditContentEN("access_token.generate", params), c.ClientIP(), "access_token.generate", params, nil, nil, c)
	common.ApiSuccess(c, gin.H{
		"token":      raw,
		"expires_at": token.ExpiresAt,
		"scopes":     payload.Scopes,
	})
}

// RevokeDesktopToken 让桌面端退出登录时撤销自己正在使用的 PAT。
// 只能撤销请求所携带的那一枚令牌，不能借此管理其他令牌；网页会话请求一律拒绝。
func RevokeDesktopToken(c *gin.Context) {
	identity, ok := middleware.GetStepUpIdentity(c)
	tokenID, isToken := model.ParseAccessTokenSessionID(identity.SessionID)
	if !ok || !isToken {
		writeAccessTokenError(c, http.StatusForbidden, "ACCESS_TOKEN_REQUIRED", "Only an access token can revoke itself.")
		return
	}
	token, err := model.DeleteUserAccessToken(identity.UserID, tokenID)
	if errors.Is(err, model.ErrAccessTokenNotFound) {
		writeAccessTokenError(c, http.StatusNotFound, "ACCESS_TOKEN_NOT_FOUND", model.ErrAccessTokenNotFound.Error())
		return
	}
	if err != nil {
		writeSecurityOperationError(c, err)
		return
	}
	recordUserSecurityAudit(c, identity.UserID, "access_token.revoke", map[string]any{"token_id": token.Id, "name": token.Name, "token_ref": token.TokenHash, "client": "desktop"})
	common.ApiSuccess(c, nil)
}
