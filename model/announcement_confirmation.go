package model

import "gorm.io/gorm/clause"

// AnnouncementConfirmation 记录账户明确确认过的公告版本。
// 联合主键把同一账户对同一版本的多次确认合并成一条记录。
// 只保存版本标识。公告正文与分组权限仍由公告配置决定。
// 账户列放在主键首位，读取确认与清理账户都可以按该列筛选。
type AnnouncementConfirmation struct {
	UserID  int    `gorm:"primaryKey;autoIncrement:false"`
	Version string `gorm:"primaryKey;size:80"`
}

// ConfirmAnnouncement 追加一次确认。两台设备同时确认同一版本时，后到请求也成功。
// 单条插入不需要先读后写，确认不同版本的请求各自保留。
// 数据库故障仍通过返回值交给调用方，弹窗可以保留并重试。
func ConfirmAnnouncement(userID int, version string) error {
	return DB.Clauses(clause.OnConflict{DoNothing: true}).Create(&AnnouncementConfirmation{
		UserID: userID, Version: version,
	}).Error
}

// GetConfirmedAnnouncementVersions 仅读取当前账户有权确认的版本，查询大小由公告数量限制。
// 空列表返回空数组，保持前端初始化与已确认列表的契约一致。
// 当前不可见或已经换版的记录无需返回，减少历史记录增长对响应的影响。
func GetConfirmedAnnouncementVersions(userID int, versions []string) ([]string, error) {
	confirmed := []string{}
	if len(versions) == 0 {
		return confirmed, nil
	}
	err := DB.Model(&AnnouncementConfirmation{}).
		Where("user_id = ? AND version IN ?", userID, versions).
		Pluck("version", &confirmed).Error
	return confirmed, err
}
