package controller

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	perfmetrics "github.com/QuantumNous/new-api/pkg/perf_metrics"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/perf_metrics_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

// 真实走管理入口、调度租约、渠道适配、SQLite 写入和广场指标读取。
// 仅将上游替换为本地 HTTP 服务，确保验收不会消耗实际服务商额度。
func TestModelProbeBatch(t *testing.T) {
	// 临时主库隔离任务和模型设置；日志表用于正常渠道测试链路。
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.SystemTask{}, &model.SystemTaskLock{}, &model.ModelProbeAnswer{}, &model.PerfMetric{}, &model.Option{}, &model.Log{}))
	require.NoError(t, db.Create(&model.User{Username: "probe-root", Role: common.RoleRootUser, Group: "default"}).Error)
	// 使用生产适配器的 HTTP client，断言真正收到的请求而非仅断言 DTO。
	service.InitHttpClient() // 测试仍经过项目自己的渠道传输层。
	// 探测重用渠道测试的价格校验，夹具显式配置三种模型的价格。
	prices := ratio_setting.ModelPrice2JSONString()
	t.Cleanup(func() { require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(prices)) })
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{"gpt-4":1,"gpt-4o":1,"gpt-4o-mini":1}`))
	// 测试开始时未配置自动探测；保存配置后服务器应独立入队同一份题目。
	if common.OptionMap == nil {
		common.OptionMap = map[string]string{}
	}
	// 恢复配置快照，确保其他定时任务相关用例看到原有开关和题目。
	before := perf_metrics_setting.GetSetting().Probe
	defer func() {
		data, _ := common.Marshal(before)
		require.NoError(t, model.UpdateOption(perf_metrics_setting.ProbeOption, string(data)))
	}()
	require.Error(t, model.UpdateOption(perf_metrics_setting.ProbeOption, `{"enabled":true,"minutes":0,"question":"x"}`))
	require.NoError(t, model.UpdateOption(perf_metrics_setting.ProbeOption, `{"enabled":true,"minutes":2,"question":"第一行\n第二行"}`))
	// 调度器按相同接口读取时间单位、开关与快照，避免分钟数被误解为秒数。
	h := modelProbeHandler{}
	const question = "第一行\n第二行"
	require.True(t, h.Enabled())                             // 无人调用时是否会创建任务取决于这个实际调度入口。
	require.Equal(t, 2*time.Minute, h.Interval())            // 覆盖分钟到时长的换算，避免周期错成秒。
	require.Equal(t, probePayload{question}, h.NewPayload()) // 问题快照必须保留管理员输入的换行。
	// 三种响应分别覆盖正常长回答、HTTP 错误、HTTP 200 但没有回答。
	// 非文本模型不应请求上游，重复分组也不能导致重复发送。
	reply := " " + strings.Repeat("1234567890", 1200) + "\n" // 超过旧探活的预览长度，完整匹配才能证明未截断。
	// 按上游收包统计真实调用次数；不把数据库新增行当作发送证明。
	requests := make(chan string, 6)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 只约束业务关心的请求合同，适配器仍可按渠道需要补充其他字段。
		// 从上游收到的原始 JSON 判断字段是否存在，避免把缺省误认成显式的零或 null。
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			http.Error(w, "invalid", 400)
			return
		}
		req := gjson.ParseBytes(data)
		name := req.Get("model").String()
		// 渠道覆写中的采样参数也不能出现在探测请求里。
		for _, key := range []string{"temperature", "top_p", "frequency_penalty", "presence_penalty", "max_tokens", "max_completion_tokens", "max_output_tokens"} {
			if req.Get(key).Exists() {
				t.Errorf("upstream received %s for %s", key, name)
			}
		}
		// 继续校验题目与渠道覆写的无关字段，防止整个覆写机制被跳过。
		if req.Get("messages.#").Int() != 1 || req.Get("messages.0.content").String() != question || req.Get("user").String() != "probe-test" {
			t.Error("unexpected probe inputs")
		}
		requests <- name
		w.Header().Set("Content-Type", "application/json") // 采用真实上游协议标识，交给适配器识别。
		// 把失败模型排在成功模型前面，验证循环能越过已失败的上游。
		if name == "gpt-4" {
			http.Error(w, `{"error":{"message":"unavailable"}}`, 503)
			return
		}
		answer := reply
		// 只有空白的 message 不是可供归因的回答，不能被 200 状态掩盖。
		if name == "gpt-4o" {
			answer = " "
		}
		// 返回正常 usage，让空回答走正文校验而不是用量错误分支。
		data, _ = common.Marshal(gin.H{"model": name, "choices": []any{gin.H{"message": gin.H{"role": "assistant", "content": answer}}}, "usage": gin.H{"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}})
		_, _ = w.Write(data)
	}))
	defer up.Close() // 即便断言中止，也关闭测试监听器。
	// 两个实际分组配置同一个模型；同一轮不应因为分组数量增加额外请求。
	override := `{"temperature":0.7,"top_p":1,"frequency_penalty":0,"presence_penalty":0,"user":"probe-test"}`
	channel := model.Channel{ParamOverride: &override, Name: "probe", Type: constant.ChannelTypeOpenAI, BaseURL: &up.URL, Key: "test", Models: "gpt-4,gpt-4o,gpt-4o-mini,text-embedding-3-small", Group: "vip,default", Status: common.ChannelStatusEnabled}
	require.NoError(t, channel.Insert()) // 通过正常渠道入口同时建立 ability 记录。
	// 通过手动 API 创建任务，再用系统实际领取逻辑运行。
	start := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Request = httptest.NewRequest("POST", "/api/system-task/model-probe", strings.NewReader(body))
		StartModelProbe(c)
		return w
	}
	require.Equal(t, 400, start(`{"question":" "}`).Code) // 非法输入不应占用唯一的活动任务。
	body, _ := common.Marshal(h.NewPayload())
	response := start(string(body))
	require.Equal(t, 200, response.Code)
	require.Equal(t, 409, start(string(body)).Code) // 重复触发必须清楚说明冲突。
	// 领取真实任务后才能更新进度和完成状态，直接伪造运行中状态会绕过租约。
	id := gjson.Get(response.Body.String(), "data.id").Int()
	task, ok, err := model.ClaimSystemTask(id, h.Type(), "probe-runner", time.Now().Unix()+60)
	require.NoError(t, err)
	require.True(t, ok)                                    // 有真实执行者才能完成任务。
	h.Run(context.Background(), task, "probe-runner")      // 使用生产任务处理器写入最终状态和回答。
	require.Len(t, requests, 3)                            // 跳过的向量模型不消耗上游额度。
	saved, err := model.GetSystemTaskByTaskID(task.TaskID) // 从持久层重新读取，避免只检查内存对象。
	require.NoError(t, err)
	require.Equal(t, model.SystemTaskStatusSucceeded, saved.Status, saved.Error)
	require.JSONEq(t, `{"succeeded":1,"failed":2,"skipped":1}`, saved.Result) // 批次摘要必须覆盖全部结果，包括跳过项。
	// 管理接口可以直接拿回首尾空白与全部长数字，广场仅获得聚合样本。
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Params = gin.Params{{Key: "task_id", Value: task.TaskID}}
	GetModelProbeAnswers(c) // 经实际读取处理器检查归档的可用性。
	// 依赖模型名取回特定结果，避免把 SQL 自增键当成固定的模型排序。
	rows := gjson.Get(w.Body.String(), "data")
	require.Len(t, rows.Array(), 4)                                                       // 每个模型独立持久化，不以成功数作为样本总数。
	require.Equal(t, "HTTP 503", rows.Get(`#(model=="gpt-4").error`).String())            // 只保存上游状态，原始错误正文不会进入样本。
	require.Equal(t, reply, rows.Get(`#(model=="gpt-4o-mini").answer`).String())          // 包括第一个空格和最后一个换行。
	require.Equal(t, "Empty model answer", rows.Get(`#(model=="gpt-4o").error`).String()) // 上游可访问但没有回答，不能归为正常。
	// 分别验证成功与失败的广场统计，不能只以历史表中有数据作为验收。
	for _, name := range []string{"gpt-4", "gpt-4o-mini"} {
		metrics, err := perfmetrics.Query(perfmetrics.QueryParams{Model: name, Group: "default", Hours: 1})
		require.NoError(t, err)
		require.NotEmpty(t, metrics.Series) // 无人进行常规调用时也应能查到广场样本。
		want := 0.0
		if name == "gpt-4o-mini" {
			want = 100
		}
		require.Equal(t, want, metrics.Summary.SuccessRate) // 空回答或 HTTP 错误都不应给广场贡献成功样本。
	}
}

// 核对其他文本协议实际发出的 JSON，包括适配器会补 max_tokens 的 Messages。
// 模拟上游统一返回 400，验证必填参数被拒绝时保留真实错误，不补值重试。
func TestModelProbeWireParameters(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	// 模型经过真实的价格校验；在此用例内提供价格，使其可单独运行。
	prices := ratio_setting.ModelPrice2JSONString()
	t.Cleanup(func() { require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(prices)) })
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{"gpt-4o":1}`))
	// 模拟系统任务的用户上下文，沿用正常路由和适配器。
	user := model.User{Username: "probe-wire", Role: common.RoleRootUser, Group: "default"}
	require.NoError(t, db.Create(&user).Error)
	service.InitHttpClient()

	for _, tc := range []struct {
		channelType int
		endpoint    constant.EndpointType
		textPath    string
	}{
		{constant.ChannelTypeOpenAI, constant.EndpointTypeOpenAIResponse, "input.0.content"},
		{constant.ChannelTypeAnthropic, constant.EndpointTypeAnthropic, "messages.0.content"},
		{constant.ChannelTypeGemini, constant.EndpointTypeGemini, "contents.0.parts.0.text"},
	} {
		t.Run(string(tc.endpoint), func(t *testing.T) {
			const question = "保留原题中的 temperature 和 max_tokens"
			// 保存上游实际收到的字节；容量允许捕获意外的第二次请求。
			calls := make(chan string, 2)
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				data, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
				}
				// 只采集请求，避免上游响应的协议格式影响对发送参数的判断。
				calls <- string(data)
				http.Error(w, `{"error":{"message":"invalid request"}}`, http.StatusBadRequest)
			}))
			defer up.Close()
			// 通过渠道覆写模拟不同协议使用的大小写和嵌套，显式 null 也应被移除。
			override := `{"max_output_tokens":123,"top_p":null,"generationConfig":{"topP":1,"frequencyPenalty":0},"generation_config":{"temperature":0.7}}`
			channel := model.Channel{Name: "wire", Type: tc.channelType, Status: common.ChannelStatusEnabled, BaseURL: &up.URL, Key: "test", ParamOverride: &override}
			result := runChannelTest(context.Background(), &channel, user.Id, "gpt-4o", string(tc.endpoint), false, &modelProbeInput{"default", question})
			require.Equal(t, http.StatusBadRequest, result.upstreamStatus, result.localErr)
			require.Len(t, calls, 1) // 上游拒绝后没有补上限再次调用。
			body := gjson.Parse(<-calls)
			require.Equal(t, question, body.Get(tc.textPath).String()) // 题目里提及的同名参数仍按原文保留。
			// 同时校验原生模板、协议转换及渠道覆写都没有在最终请求留下生成参数。
			for _, key := range []string{"max_tokens", "max_output_tokens", "temperature", "top_p", "generationConfig", "generation_config"} {
				require.False(t, body.Get(key).Exists(), key)
			}
		})
	}
}

// 多协议适配的回归重点是只提取可见正文，防止将思维链或整个响应 JSON 混入样本。
func TestModelProbeAnswers(t *testing.T) {
	// 厂商以不同的结构表示可见文本，检查返回文本而非只断言解析没有报错。
	for _, tc := range []struct {
		ep         constant.EndpointType
		body, want string
	}{
		{constant.EndpointTypeAnthropic, `{"content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"ab"},{"type":"text","text":" c"}]}`, "ab c"},
		{constant.EndpointTypeGemini, `{"candidates":[{"content":{"parts":[{"thought":true,"text":"private"},{"text":"xyz"}]}}]}`, "xyz"},
		{constant.EndpointTypeOpenAIResponse, `{"output":[{"type":"message","content":[{"type":"output_text","text":" 123 " }]}]}`, " 123 "},
	} {
		got, err := probeAnswer([]byte(tc.body), tc.ep, false)
		require.NoError(t, err)
		require.Equal(t, tc.want, got)
	}
	// 流传输收到半截数字就断开时，即使已有 delta 也不能报成功。
	// 先发送文本增量，再分别测试连接中断与正常完成两个结局。
	delta := []byte("data: " + `{"type":"response.output_text.delta","delta":"123"}` + "\n")
	_, err := probeAnswer(delta, constant.EndpointTypeOpenAIResponse, true)
	require.Error(t, err)
	done := append(delta, []byte("data: "+`{"type":"response.completed","response":{}}`+"\n")...) // 模拟没有重复附带 output 的终帧。
	got, err := probeAnswer(done, constant.EndpointTypeOpenAIResponse, true)
	require.NoError(t, err)
	require.Equal(t, "123", got)
}
