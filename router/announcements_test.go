package router

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/console_setting"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// 通过实际路由验证会话分组、匿名可见范围和全局状态响应。
func TestTimelineAnnouncementsRoutes(t *testing.T) {
	// 使用隔离数据库签发会话，让真实中间件读取用户分组。
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "announcements.db")), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, sqlDB.Close()) })
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.UserSession{}, &model.AnnouncementConfirmation{}))
	// 离开用例时恢复全局连接，避免影响其他路由测试。
	previousDB, previousRedis := model.DB, common.RedisEnabled
	model.DB, common.RedisEnabled = db, false
	t.Cleanup(func() { model.DB, common.RedisEnabled = previousDB, previousRedis })

	// 存量公告、仅允许一组、仅排除一组、规则冲突各用独立正文。
	// 时间不同，顺带验证过滤后仍按发布时间降序投放。
	settings := console_setting.GetConsoleSetting()
	common.OptionMapRWMutex.Lock()
	previous := *settings
	settings.AnnouncementsEnabled = true
	settings.Announcements = `[
        {"id":1,"content":"public","publishDate":"2026-12-10T12:00:00Z"},
        {"id":2,"content":"premium only","publishDate":"2026-12-11T12:00:00Z","visible_groups":["premium"]},
        {"id":3,"content":"except premium","publishDate":"2026-12-12T12:00:00Z","hidden_groups":["premium"]},
        {"id":4,"content":"excluded by both","publishDate":"2026-12-12T13:00:00Z","visible_groups":["premium"],"hidden_groups":["premium"]}
    ]`
	common.OptionMapRWMutex.Unlock()
	t.Cleanup(func() {
		common.OptionMapRWMutex.Lock()
		*settings = previous
		common.OptionMapRWMutex.Unlock()
	})

	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetApiRouter(engine)
	for _, tc := range []struct {
		name  string
		group string
		want  []string
	}{
		{name: "anonymous", want: []string{"public"}},
		{name: "included group", group: "premium", want: []string{"premium only", "public"}},
		{name: "other group", group: "basic", want: []string{"except premium", "public"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// 自报分组的参数不改变可见范围。匿名访问时不提供会话。
			request := httptest.NewRequest(http.MethodGet, "/api/announcements?group=premium", nil)
			if tc.group != "" {
				user := model.User{
					Username: tc.group, Group: tc.group, AffCode: tc.group,
					Status: common.UserStatusEnabled, Role: common.RoleCommonUser, AuthVersion: 1,
				}
				require.NoError(t, db.Create(&user).Error)
				bundle, err := service.CreateLoginSession(user.Id, "password", "127.0.0.1", "announcement-test")
				require.NoError(t, err)
				request.Header.Set("Authorization", "Bearer "+bundle.AccessToken)
			}
			response := httptest.NewRecorder()
			engine.ServeHTTP(response, request)
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())
			// 客户端只收到可见正文及其版本。分组响应禁止共享缓存。
			require.Contains(t, response.Header().Get("Cache-Control"), "no-store")
			var payload struct{ Data []map[string]any }
			require.NoError(t, common.Unmarshal(response.Body.Bytes(), &payload))
			require.Len(t, payload.Data, len(tc.want))
			for i, item := range payload.Data {
				require.Equal(t, tc.want[i], item["content"])
				require.NotEmpty(t, item["version"])
				require.NotContains(t, item, "visible_groups")
				require.NotContains(t, item, "hidden_groups")
			}
		})
	}

	// 旧客户端读取可共享的全局状态时，也只能拿到公开正文。
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/status", nil))
	require.Equal(t, http.StatusOK, response.Code)
	var status struct {
		Data struct{ Announcements []map[string]any }
	}
	require.NoError(t, common.Unmarshal(response.Body.Bytes(), &status))
	require.Len(t, status.Data.Announcements, 1)
	require.Equal(t, "public", status.Data.Announcements[0]["content"])
}

// 用两次登录模拟同一用户的两台设备，并验证另一账户不会继承确认。
// 响应只携带当前可见版本。版本更新和分组排除同样约束写入。
func TestAnnouncementConfirmationsFollowAccount(t *testing.T) {
	// 复用真实路由和隔离的主库，会话与公告确认均走正式模型。
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "confirmations.db")), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, sqlDB.Close()) })
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.UserSession{}, &model.AnnouncementConfirmation{}))
	previousDB, previousRedis := model.DB, common.RedisEnabled
	model.DB, common.RedisEnabled = db, false
	t.Cleanup(func() { model.DB, common.RedisEnabled = previousDB, previousRedis })

	// 设置快照包含站点公告、公共时间线与仅一组可确认的条目。
	settings := console_setting.GetConsoleSetting()
	common.OptionMapRWMutex.Lock()
	previousSettings, previousOptions := *settings, common.OptionMap
	common.OptionMap = map[string]string{"Notice": "Site announcement"}
	settings.AnnouncementsEnabled = true
	settings.Announcements = `[
		{"id":1,"content":"Public timeline","publishDate":"2026-12-19T12:00:00Z"},
		{"id":2,"content":"Premium timeline","publishDate":"2026-12-19T13:00:00Z","visible_groups":["premium"]}
	]`
	common.OptionMapRWMutex.Unlock()
	t.Cleanup(func() {
		common.OptionMapRWMutex.Lock()
		*settings, common.OptionMap = previousSettings, previousOptions
		common.OptionMapRWMutex.Unlock()
	})

	gin.SetMode(gin.TestMode)
	engine := gin.New()
	SetApiRouter(engine)
	// 分组与会话都由服务端生成，客户端不能选择写入账户。
	owner := model.User{Username: "owner", AffCode: "own", Group: "premium", Status: common.UserStatusEnabled, Role: common.RoleCommonUser, AuthVersion: 1}
	other := model.User{Username: "other", AffCode: "oth", Group: "basic", Status: common.UserStatusEnabled, Role: common.RoleCommonUser, AuthVersion: 1}
	require.NoError(t, db.Create(&owner).Error)
	require.NoError(t, db.Create(&other).Error)
	login := func(id int) *service.AuthBundle {
		bundle, err := service.CreateLoginSession(id, "password", "127.0.0.1", "confirmation-test")
		require.NoError(t, err)
		return bundle
	}
	first, second, another := login(owner.Id), login(owner.Id), login(other.Id)
	require.NotEqual(t, first.Session.SID, second.Session.SID)

	request := func(method, path string, bundle *service.AuthBundle, sid, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if bundle != nil {
			req.Header.Set("Authorization", "Bearer "+bundle.AccessToken)
		}
		req.Header.Set("X-Auth-Session", sid)
		req.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		engine.ServeHTTP(response, req)
		return response
	}
	type snapshot struct {
		Notice            struct{ Version string }
		Data              []struct{ Version string }
		ConfirmedVersions []string `json:"confirmed_versions"`
	}
	read := func(bundle *service.AuthBundle) snapshot {
		response := request(http.MethodGet, "/api/announcements", bundle, "", "")
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())
		var payload snapshot
		require.NoError(t, common.Unmarshal(response.Body.Bytes(), &payload))
		return payload
	}
	confirm := func(bundle *service.AuthBundle, sid, version string, wantStatus int) {
		// 即使多传用户 ID，身份也来自会话，不能指定更新别人的记录。
		body, err := common.Marshal(map[string]any{"version": version, "user_id": other.Id})
		require.NoError(t, err)
		response := request(http.MethodPost, "/api/announcements/confirm", bundle, sid, string(body))
		require.Equal(t, wantStatus, response.Code, response.Body.String())
	}

	// 用服务端生成的真实版本推进确认，重试同一条必须成功。
	initial := read(first)
	require.Len(t, initial.Data, 2)
	require.NotEmpty(t, initial.Notice.Version)
	require.Empty(t, initial.ConfirmedVersions)
	require.Nil(t, read(nil).ConfirmedVersions)
	confirm(nil, "", initial.Notice.Version, http.StatusUnauthorized)
	confirm(first, another.Session.SID, initial.Notice.Version, http.StatusConflict)
	confirm(another, another.Session.SID, initial.Data[0].Version, http.StatusConflict)
	confirm(first, first.Session.SID, initial.Notice.Version, http.StatusOK)
	confirm(second, second.Session.SID, initial.Notice.Version, http.StatusOK)
	confirm(first, first.Session.SID, initial.Data[1].Version, http.StatusOK)
	require.ElementsMatch(t, []string{initial.Notice.Version, initial.Data[1].Version}, read(second).ConfirmedVersions)
	require.Empty(t, read(another).ConfirmedVersions)

	// 发布新正文后旧站点版本不可再确认，其他版本的记录仍生效。
	common.OptionMapRWMutex.Lock()
	common.OptionMap["Notice"] = "Updated site announcement"
	common.OptionMapRWMutex.Unlock()
	confirm(second, second.Session.SID, initial.Notice.Version, http.StatusConflict)
	updated := read(second)
	require.NotEqual(t, initial.Notice.Version, updated.Notice.Version)
	require.Equal(t, []string{initial.Data[1].Version}, updated.ConfirmedVersions)

	// 账户记录读失败时返回服务不可用，避免客户端看到错误的全部未读。
	// 访客仍可读取公开时间线，因为该路径不读取账户记录。
	require.NoError(t, db.Migrator().DropTable(&model.AnnouncementConfirmation{}))
	failedRead := request(http.MethodGet, "/api/announcements", second, "", "")
	require.Equal(t, http.StatusServiceUnavailable, failedRead.Code, failedRead.Body.String())
	require.Nil(t, read(nil).ConfirmedVersions)
}
