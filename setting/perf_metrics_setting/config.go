package perf_metrics_setting

import (
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/config"
)

// 探测设置作为一个选项写入，启用开关、题目和周期同时生效。
const ProbeOption = "perf_metrics_setting.probe"

type ProbeSchedule struct {
	Enabled  bool   `json:"enabled"`  // 关闭周期不影响人工发起单轮测试。
	Minutes  int    `json:"minutes"`  // 按整分钟计，下一轮间隔从上一轮完成后开始。
	Question string `json:"question"` // 单轮共享，可包含多行与挑战数字。
}

// 手动和定时入口使用相同的题目校验，保留多行及前后空白。
func ValidQuestion(q string) bool {
	return strings.TrimSpace(q) != "" && utf8.RuneCountInString(q) <= 8192 // 按 Unicode 字符计数，使中英文题目采用相同上限。
}

// 配置边界在反序列化后校验；未启用时允许保留空草稿。
func (s ProbeSchedule) Valid() bool {
	return s.Minutes >= 1 && s.Minutes <= 10080 &&
		(ValidQuestion(s.Question) || (!s.Enabled && s.Question == ""))
}

type PerfMetricsSetting struct {
	Probe         ProbeSchedule `json:"probe"`
	Enabled       bool          `json:"enabled"`
	FlushInterval int           `json:"flush_interval"`
	BucketTime    string        `json:"bucket_time"`
	RetentionDays int           `json:"retention_days"`
}

var perfMetricsSetting = PerfMetricsSetting{
	Probe:         ProbeSchedule{Minutes: 60}, // 升级时保持关闭，避免自动产生上游费用。
	Enabled:       true,
	FlushInterval: 5,
	BucketTime:    "hour",
	RetentionDays: 0,
}

func init() {
	config.GlobalConfig.Register("perf_metrics_setting", &perfMetricsSetting)
}

func GetSetting() PerfMetricsSetting {
	// 与选项热更新共用读写锁，使后台任务拿到完整配置快照。
	common.OptionMapRWMutex.RLock() // 同时读取总开关和探测计划，避免观察到热更新的中间状态。
	defer common.OptionMapRWMutex.RUnlock()
	return perfMetricsSetting
}

func GetBucketSeconds() int64 {
	switch perfMetricsSetting.BucketTime {
	case "minute":
		return 60
	case "5min":
		return 300
	case "hour":
		return 3600
	default:
		return 3600
	}
}

func GetFlushIntervalMinutes() int {
	if perfMetricsSetting.FlushInterval < 1 {
		return 1
	}
	return perfMetricsSetting.FlushInterval
}
