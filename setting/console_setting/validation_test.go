package console_setting

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// 公告分组字段必须保留旧设置兼容，并拒绝损坏的用户配置。
func TestValidateAnnouncementsGroupFilters(t *testing.T) {
	// 每个样例均通过公开设置校验入口，覆盖旧值与新规则输入。
	// 普通时间线公告结构仍然合法，旧数据库内容无需迁移。
	// 列表字段分别表示可见白名单和不可见排除组。
	// 其余输入用于确保坏配置不会被静默保存。
	cases := []struct {
		name      string
		data      string
		wantError bool
	}{
		{
			name: "existing announcement without group filters",
			// 历史公告缺少规则时必须继续对所有用户可见。
			data: `[{"content":"old","publishDate":"2026-12-10T12:00:00Z"}]`,
		},
		{
			name: "visible and hidden groups",
			// 同时支持可见白名单和不可见排除列表。
			data: `[{"content":"targeted","publishDate":"2026-12-10T12:00:00Z","visible_groups":["premium"],"hidden_groups":["trial"]}]`,
		},
		{
			name: "non-array group filters",
			// 拒绝字符串，避免把组名拆成单字符条件。
			data:      `[{"content":"bad","publishDate":"2026-12-10T12:00:00Z","visible_groups":"premium"}]`,
			wantError: true,
		},
		{
			name: "empty group names",
			// 空组名无法匹配现有用户，保存时应显式失败。
			data:      `[{"content":"bad","publishDate":"2026-12-10T12:00:00Z","hidden_groups":[""]}]`,
			wantError: true,
		},
		{
			name: "duplicate group names",
			// 重复值会让编辑列表难以维护，也没有额外投放语义。
			data:      `[{"content":"bad","publishDate":"2026-12-10T12:00:00Z","visible_groups":["premium","premium"]}]`,
			wantError: true,
		},
	}

	for _, tc := range cases {
		// 错误样例只断言入口拒绝，避免把内部提示文本当成 API 契约。
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateConsoleSettings(tc.data, "Announcements")
			if tc.wantError {
				// 只守住输入边界，不把具体报错文案当稳定契约。
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
		})
	}
}

// 公开筛选规则决定真正返回给访客的数据，因此测试匹配边界。
func TestAnnouncementVisibleToGroup(t *testing.T) {
	// 同时覆盖未配置规则、白名单、排除优先级与匿名访问。
	cases := []struct {
		name         string
		announcement map[string]any
		group        string
		visible      bool
	}{
		// 缺少新字段的存量公告仍视为公开。
		{name: "legacy announcement is public", announcement: map[string]any{}, visible: true},
		// 白名单内的精确分组可以读取公告。
		{name: "visible group matches", announcement: map[string]any{"visible_groups": []any{"premium"}}, group: "premium", visible: true},
		// 其他分组不能读取仅对 premium 开放的公告。
		{name: "visible group misses", announcement: map[string]any{"visible_groups": []any{"premium"}}, group: "basic", visible: false},
		// 排除列表优先级高于可见名单。
		{name: "hidden group wins", announcement: map[string]any{"visible_groups": []any{"premium"}, "hidden_groups": []any{"premium"}}, group: "premium", visible: false},
		// 未登录访客不能通过组白名单。
		{name: "anonymous cannot enter whitelist", announcement: map[string]any{"visible_groups": []any{"premium"}}, visible: false},
	}

	for _, tc := range cases {
		// 直接验证公开筛选决策使用的单条公告匹配结果。
		t.Run(tc.name, func(t *testing.T) {
			require.Equal(t, tc.visible, announcementVisibleToGroup(tc.announcement, tc.group))
		})
	}
}
