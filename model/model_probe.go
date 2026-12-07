package model

import (
	"context"
	"maps"
	"slices"

	"github.com/QuantumNous/new-api/setting/ratio_setting"
)

// ModelProbeAnswer 保存单个模型的一次探测。每条回答独立落库，
// 即使进程在批次中途退出，已完成的回答仍可按任务编号取回。
// 题目快照保存在关联任务的 payload，整批共用同一份原文。
type ModelProbeAnswer struct {
	ID        int64  `json:"id" gorm:"primaryKey"`                           // 同秒完成的请求仍有确定的展示顺序。
	TaskID    string `json:"task_id" gorm:"type:varchar(64);not null;index"` // 共用系统任务导出和清理边界。
	Model     string `json:"model" gorm:"size:255"`                          // 使用广场展示名，保留映射前的身份。
	Group     string `json:"group" gorm:"size:64"`
	ChannelID int    `json:"channel_id"` // 即使管理员后来更换路由，也可定位当时的上游。
	// 不使用 MySQL 的短 TEXT 限制，保留多字节和多段输出。
	Answer    string `json:"answer"`
	Status    string `json:"status" gorm:"size:16"` // 区分正常、调用失败及无文本端点。
	Error     string `json:"error,omitempty"`
	LatencyMS int64  `json:"latency_ms"` // 毫秒精度与广场延迟聚合保持一致。
	CreatedAt int64  `json:"created_at"` // 每个模型单独记录完成时间，区别于整轮启动时间。
}

// 批次内按落库顺序读取，运行期间也能查看已完成的模型。
func ListModelProbeAnswers(taskID string) ([]ModelProbeAnswer, error) {
	var answers []ModelProbeAnswer
	err := DB.Where("task_id = ?", taskID).Order("id").Find(&answers).Error
	return answers, err
}

// 广场的可见性由启用路由和精确/前后缀元数据共同决定。
// 后台每轮读取当前目录，数据库故障应让批次失败，不能当成空广场。
func ModelProbeGroups(ctx context.Context) (map[string]string, error) {
	var routes []Ability
	// 与公开汇总的分组范围对齐。历史遗留的已移除分组可能仍有 ability，
	// 如果先选到这类分组，已测模型的指标会被广场查询过滤掉。
	activeGroups := append(slices.Collect(maps.Keys(ratio_setting.GetGroupRatioCopy())), "auto")
	if err := DB.WithContext(ctx).Select("model", commonGroupCol).Where("enabled = ? AND "+commonGroupCol+" IN ?", true, activeGroups).Find(&routes).Error; err != nil {
		return nil, err
	}
	groups := make(map[string]string, len(routes))
	for _, r := range routes {
		// 同名模型每轮只发送一次。没有 default 分组时稳定选字典序第一组。
		current, exists := groups[r.Model]
		if !exists || r.Group == "default" || (current != "default" && r.Group < current) {
			groups[r.Model] = r.Group
		}
	}
	// 复用广场的名称规则；若模型命中多种规则，按已有优先级解析。
	var metadata []Model
	if err := DB.WithContext(ctx).Find(&metadata).Error; err != nil {
		return nil, err
	}
	for name, meta := range resolveModelMetadata(metadata, slices.Collect(maps.Keys(groups))) {
		// 管理员隐藏的模型即使仍有启用渠道也不发送。
		if meta.Status != 1 {
			delete(groups, name)
		}
	}
	return groups, nil
}
