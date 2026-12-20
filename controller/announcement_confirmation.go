// 公告确认接口将公开投放配置与登录账户的阅读状态组合在一起。
// 公告有两个来源。系统公告全站可见，时间线由开关和登录分组筛选。
package controller

import (
	"net/http"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting/console_setting"
	"github.com/gin-gonic/gin"
)

// 站点公告与待确认版本一起返回，客户端无需再为正文单独发一个请求。
// 没有正文时版本为空，前端不会创建确认项。
type announcementNotice struct {
	Content string `json:"content"`
	Version string `json:"version"`
}

// announcementSnapshot 在同一份配置快照中读取当前版本与正文。
// GET 响应和 POST 校验使用同一份分组规则及版本生成方式。
// 调用者提供会话中间件识别出的分组，访客使用空分组。
func announcementSnapshot(group string) (bool, []map[string]any, announcementNotice, []string) {
	// 管理端更新公告设置也使用这把锁，避免同时读取到修改前后的配置。
	// 锁只保护设置快照，确认记录的数据库查询在返回后执行。
	common.OptionMapRWMutex.RLock()
	defer common.OptionMapRWMutex.RUnlock()
	enabled := console_setting.GetConsoleSetting().AnnouncementsEnabled
	// 关闭时间线时返回空数组，系统公告仍由站点设置独立决定。
	announcements := []map[string]any{}
	if enabled {
		announcements = console_setting.GetAnnouncementsForGroup(group)
	}
	// 版本带独立命名空间，系统公告与时间线不会共享确认记录。
	// 哈希使用原文，保留对 Markdown 空白及其他内容变化的识别。
	// 相同正文在各服务实例上生成相同版本，确认不会随实例切换丢失。
	notice := announcementNotice{Content: common.OptionMap["Notice"]}
	versions := make([]string, 0, len(announcements)+1)
	if strings.TrimSpace(notice.Content) != "" {
		notice.Version = common.ETagFor("announcement-notice:v1", notice.Content)
		versions = append(versions, notice.Version)
	}
	// 分组筛选和版本生成集中在配置层，校验沿用同一份结果。
	// 配置层为所有返回条目生成字符串版本，包括没有编号的旧公告。
	for _, announcement := range announcements {
		versions = append(versions, announcement["version"].(string))
	}
	return enabled, announcements, notice, versions
}

// GetTimelineAnnouncements 返回当前身份可见的时间线。
// 登录响应同时提供站点公告的正文、版本和账户已读记录，避免请求分别返回时串版本。
// 访客继续用公开站点公告接口，响应中没有个人确认状态。
func GetTimelineAnnouncements(c *gin.Context) {
	enabled, announcements, notice, versions := announcementSnapshot(c.GetString("group"))
	// 保留原响应字段，现有时间线调用方仍可只读取 data。
	response := gin.H{
		"success": true, "message": "", "announcements_enabled": enabled, "data": announcements,
	}
	// 可选认证先识别网页会话。访客不查询确认表。
	if userID := c.GetInt("id"); userID > 0 {
		confirmed, err := model.GetConfirmedAnnouncementVersions(userID, versions)
		if err != nil {
			// 读取失败时返回错误，避免把暂时无法读取的记录误当成全部未读。
			common.SysError("Failed to read announcement confirmations: " + err.Error())
			common.ApiErrorStatus(c, http.StatusServiceUnavailable, common.NewMessage("Please try again later."))
			return
		}
		// 只在登录响应中附带账户状态，路由禁止中间缓存存储这份快照。
		response["notice"], response["confirmed_versions"] = notice, confirmed
	}
	c.JSON(http.StatusOK, response)
}

// ConfirmAnnouncement 只确认当前账户可见的具体版本，避免旧弹窗标记新正文。
// 两台设备确认同一版本时，存储层幂等处理重复请求。
func ConfirmAnnouncement(c *gin.Context) {
	// 令牌校验仍由 UserAuth 完成。预期会话只用来拒绝切换账号后的旧请求。
	// 客户端会话标识只用于对照，数据库写入使用已验证的账户 ID。
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok || c.GetHeader("X-Auth-Session") != identity.SessionID {
		common.ApiErrorStatus(c, http.StatusConflict, common.NewMessage("Please try again later."))
		return
	}
	// 两类版本都有长度上界，先拒绝空值和超长输入。
	var input struct {
		Version string `json:"version" binding:"required,max=80"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid parameters"))
		return
	}
	// 账户和分组均由鉴权中间件提供。请求正文只有需要确认的版本。
	// 每次写入前都按当前设置校验，弹窗加载时的分组和版本仅用于展示。
	_, _, _, versions := announcementSnapshot(c.GetString("group"))
	// 版本撤回、更新或因分组改变而不可见时，提示客户端重新取快照。
	if !slices.Contains(versions, input.Version) {
		common.ApiErrorStatus(c, http.StatusConflict, common.NewMessage("Please try again later."))
		return
	}
	// 写入异常记录原因，并让客户端停留在本条公告等待重试。
	if err := model.ConfirmAnnouncement(identity.UserID, input.Version); err != nil {
		common.SysError("Failed to save announcement confirmation: " + err.Error())
		common.ApiErrorStatus(c, http.StatusServiceUnavailable, common.NewMessage("Please try again later."))
		return
	}
	// 服务器确认成功后，前端才推进到下一条公告。
	// 响应无需重传全部公告，前端可以用提交的版本更新当前会话缓存。
	common.ApiSuccess(c, nil)
}
