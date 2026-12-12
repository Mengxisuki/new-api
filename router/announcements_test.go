package router

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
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
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.UserSession{}))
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
