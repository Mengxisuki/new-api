package controller

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	perfmetrics "github.com/QuantumNous/new-api/pkg/perf_metrics"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/relayconvert"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/perf_metrics_setting"
	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"
	"gorm.io/gorm"
)

// 同一类型只有一个活动任务，手动启动与定时调度共用数据库租约。
// 调度注册发生在主节点启动阶段，配置由工作线程每轮读取。
// 执行进程与发起 HTTP 请求的进程可以不同，不能依赖内存中的当前问题。
type modelProbeHandler struct{}

// 入队时冻结问题；之后修改设置只影响新任务。
type probePayload struct {
	Question string `json:"question"` // 保留原始换行，不能按行拆成独立问题。
}

// 渠道测试内部只需要实际分组与问题。
// 这个类型不提供 JSON 入口，管理请求不能指定渠道、凭证或测试用户。
type modelProbeInput struct{ group, question string } // group 属于这次选路，不能从 root 账户的默认分组反推。

// 类型名称也是系统任务的唯一活动键，不能按题目另建并发队列。
func (modelProbeHandler) Type() string { return model.SystemTaskTypeModelProbe }
func (modelProbeHandler) Enabled() bool {
	// 总开关关闭后不再自动产生上游请求。
	// 手动试题有独立入口，因此不用先保存一个周期。
	cfg := perf_metrics_setting.GetSetting()
	return cfg.Enabled && cfg.Probe.Enabled && cfg.Probe.Valid() // 缺少有效计划时调度器不创建空批次。
}

// 调度器以最近任务的更新时间计算间隔；这里的输入单位是分钟。
func (modelProbeHandler) Interval() time.Duration {
	return time.Duration(perf_metrics_setting.GetSetting().Probe.Minutes) * time.Minute
}

// 只冻结可回放的用户输入，分组、渠道可用性按真正执行时的目录决定。
func (modelProbeHandler) NewPayload() any {
	return probePayload{Question: perf_metrics_setting.GetSetting().Probe.Question} // 序列化进任务表的合同仅包含题目，不含运行凭证。
}

// 手动运行使用表单当前的题目，便于先验证一次再保存定时计划。
func StartModelProbe(c *gin.Context) {
	// 普通渠道测试的默认问候语无法配对历史挑战。
	// 空白、非法 JSON 或超长题目都应在创建任务前返回客户端。
	var payload probePayload
	if c.ShouldBindJSON(&payload) != nil || !perf_metrics_setting.ValidQuestion(payload.Question) {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid parameters"))
		return
	}
	// 入队成功仅说明任务已持久化，实际的模型结果通过批次 ID 查询。
	task, created, err := service.EnqueueSystemTask(model.SystemTaskTypeModelProbe, payload)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	// 相邻的手动点击或定时调度可能抢先入队。
	// 使用冲突响应，避免页面把其他题目的任务当成这次测试。
	if !created {
		common.ApiErrorStatus(c, http.StatusConflict, common.NewMessage("A model probe is already running"))
		return
	}
	common.ApiSuccess(c, task.ToResponse()) // 客户端据服务端生成的 ID 跟踪任务。
}

// 原文只通过 root 任务接口读取；公共性能接口仍只读聚合指标。
func GetModelProbeAnswers(c *gin.Context) {
	// 查询参数只有系统任务编号，无需让浏览器接触上游 endpoint 或密钥。
	answers, err := model.ListModelProbeAnswers(c.Param("task_id"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, answers) // 行内无历史题目，导出方按同一任务键关联。
}

// 先生成每个模型的一条记录，再更新广场指标，避免存储失败时显示虚假的完成状态。
// 串行发送限制探测的额外并发；模型超时、空回答和上游错误都不妨碍下一项。
func (modelProbeHandler) Run(ctx context.Context, task *model.SystemTask, runner string) {
	// 每个模型独占一种结果。先填零值，使空目录与单一状态的报告格式一致。
	counts := map[string]int{"succeeded": 0, "failed": 0, "skipped": 0}
	err := runProbeBatch(ctx, task, runner, counts) // 计数以已落库模型为准，后续错误也能保留部分结果。
	if err != nil {
		finishSystemTaskHandler(task, runner, model.SystemTaskStatusFailed, counts, err)
		return
	}
	// 这里的成功表示遍历完成；即使所有上游都失败，逐模型的失败记录仍可查看。
	finishSystemTaskHandler(task, runner, model.SystemTaskStatusSucceeded, counts, nil)
}

// 任务级错误中止整批；一次上游调用失败则在对应模型的状态中说明。
func runProbeBatch(ctx context.Context, task *model.SystemTask, runner string, counts map[string]int) error {
	var payload probePayload
	// 手动与定时任务统一从库内 payload 开始执行，服务重启后也沿用原题。
	if err := task.DecodePayload(&payload); err != nil { // 任务持久化采用与人工触发接口相同的 JSON 字段名。
		return err
	}
	// 持久化边界再次校验，异常任务不能带着空字符串调用上游。
	if !perf_metrics_setting.ValidQuestion(payload.Question) {
		return errors.New("invalid probe question")
	}
	// 目录快照确定本轮分母，执行期间新增模型留待下一轮。
	groups, err := model.ModelProbeGroups(ctx)
	if err != nil {
		return err
	}
	// 沿用系统渠道测试的账户上下文，适配器仍通过既有逻辑处理模型映射与价格配置。
	// 整批共用一个身份，避免对每个模型重复查询系统用户。
	userID, err := resolveChannelTestUserID(nil)
	if err != nil {
		return err
	}
	// 进度供系统任务面板查看，节流逻辑由已有 reporter 维护。
	// 耗时很长的一轮也能显示分母，完成计数要等到对应回答写入后更新。
	report := service.NewSystemTaskProgressReporter(task, runner)
	report(0, len(groups)) // 空目录也要能正常结束并产生零计数记录。
	// 稳定的模型顺序便于比较不同轮次，也避免随机 map 顺序打乱导出文件。
	for i, name := range slices.Sorted(maps.Keys(groups)) {
		// 父上下文来自租约续期；停止领取新模型可以减少失去所有权后的额外请求。
		if err := ctx.Err(); err != nil {
			return err
		}
		// 分组确定后按线上权重选一个渠道，避免一个模型重复消耗上游配额。
		group := groups[name]
		// 重试索引零表示正常路由的首选优先级，测试过程不切换备用渠道。
		channel, err := model.GetChannel(group, name, 0, nil)
		// 渠道在选路期间被删除只影响当前模型，连接数据库的故障则中止任务。
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		row := probeSquareModel(ctx, name, group, channel, userID, payload.Question)
		// 问题可能在不同轮次重复；用任务键关联回答，不能按问题文本回查。
		row.TaskID = task.TaskID // 逐模型提交避免长事务占用数据库连接。
		// 租约取消后 WithContext 拒绝落当前样本；此前已落的样本可继续导出。
		if err := model.DB.WithContext(ctx).Create(&row).Error; err != nil {
			return err
		}
		counts[row.Status]++ // 落库出错的样本不能增加已处理计数。
		// 探测不生成请求吞吐量或首 token 时间的估计值，只提交实测耗时和结果。
		if row.Status != "skipped" {
			perfmetrics.Record(perfmetrics.Sample{Model: name, Group: group, LatencyMs: row.LatencyMS, Success: row.Status == "succeeded"})
		}
		report(i+1, len(groups)) // 面板进度按模型计，跳过项也属于已经检查的模型。
	}
	return nil
}

// 真实调用的耗时与回答来自同一次请求，失败记录也保留实际路由。
func probeSquareModel(ctx context.Context, name, group string, channel *model.Channel, userID int, question string) model.ModelProbeAnswer {
	// 默认以失败构造记录，只有拿到可见正文才能改成成功。
	row := model.ModelProbeAnswer{Model: name, Group: group, Status: "failed"}
	// 路由目录与真正发送之间可能停用渠道；此时记录不可用，不发往已停用的目标。
	if channel == nil || channel.Status != common.ChannelStatusEnabled {
		row.Error = "No available channel"
		return row
	}
	// 广场名可能映射到上游别名，保留外部模型名及实际渠道编号便于对照。
	row.ChannelID = channel.Id // 执行结束后不再按动态配置回推渠道。
	endpoint := probeEndpoint(channel, row.Model)
	if endpoint == "" {
		// 纯图像、重排、向量等接口不能作答；不计入成功率分母。
		row.Status = "skipped"
		row.Error = "No text generation endpoint"
		return row
	}
	start := time.Now()
	// 超时针对单个上游调用；父任务的取消仍会传到适配器。
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel() // 快速响应后立即释放单请求计时器。
	// 普通文本优先使用一次性响应；原生 Codex 沿用既有流式探活要求。
	stream := shouldUseStreamForAutomaticChannelTest(channel)
	result := runChannelTest(ctx, channel, userID, row.Model, string(endpoint), stream, &modelProbeInput{row.Group, question})
	// 计时范围含请求转换及接收回答，排队和写入样本的时间不计入模型延迟。
	row.LatencyMS = time.Since(start).Milliseconds()
	if result.localErr != nil {
		// 错误体可能携带上游密钥或 URL，历史记录只保留可定位的错误码。
		row.Error = "Channel test failed"
		if result.newAPIError != nil {
			row.Error = string(result.newAPIError.GetErrorCode())
		}
		// 真实 HTTP 状态能区分上游限流与服务不可用，不能使用网关包装后的通用 500。
		if result.upstreamStatus != 0 {
			row.Error = fmt.Sprintf("HTTP %d", result.upstreamStatus)
		}
		// 取消或超时没有可信的上游状态，优先显示上下文原因。
		if ctx.Err() != nil {
			row.Error = ctx.Err().Error()
		}
		return row
	}
	// 适配器已完成凭证与协议处理，这里读取的是客户端本应看到的响应。
	// HTTP 200 和有效 usage 均不足以证明模型返回了可用于检测的文字。
	answer, err := probeAnswer(result.responseBody, endpoint, stream)
	if err != nil {
		row.Error = err.Error()
		return row
	}
	row.Answer = answer
	row.Status = "succeeded" // 记录成功前已经核对可见回答非空。
	return row
}

// 渠道测试的常规探活可能走非文本端点，本功能只接受能返回回答的协议。
func probeEndpoint(ch *model.Channel, name string) constant.EndpointType {
	// 异步绘图等渠道没有同步作答路径，向量专用渠道也不产生文字。
	if !supportsChannelTest(ch.Type) || ch.Type == constant.ChannelTypeMokaAI {
		return ""
	}
	lower := strings.ToLower(name)
	// 有些兼容渠道声明通用 Chat 协议，仍需识别其中已知的非对话模型。
	if common.IsImageGenerationModel(name) || strings.Contains(lower, "embed") || strings.Contains(lower, "rerank") || strings.HasPrefix(lower, "bge-") || strings.HasPrefix(lower, "m3e") {
		return ""
	}
	// 优先级来自所选渠道，同名模型在其他渠道的能力不代表当前上游支持。
	endpoints := common.GetEndpointTypesByChannelType(ch.Type, name)
	// 高级自定义渠道的路由表可为同一渠道内的每个模型指定独立协议。
	if ch.Type == constant.ChannelTypeAdvancedCustom {
		if cfg := ch.GetOtherSettings().AdvancedCustom; cfg != nil {
			endpoints = cfg.SupportedEndpointTypesForModel(name)
		}
	}
	// 网关型渠道同时声明多协议；Codex 系列优先走 Responses。
	if strings.Contains(lower, "codex") && slices.Contains(endpoints, constant.EndpointTypeOpenAIResponse) {
		return constant.EndpointTypeOpenAIResponse
	}
	// 尊重适配器的协议顺序；压缩上下文和搜索接口不接收普通问答。
	for _, ep := range endpoints {
		switch ep {
		case constant.EndpointTypeOpenAI, constant.EndpointTypeOpenAIResponse, constant.EndpointTypeAnthropic, constant.EndpointTypeGemini:
			return ep
		}
	}
	return ""
}

// 广场探测与普通渠道探活共用协议模板，但题目需要模型按自身默认参数作答。
// 在模型映射、计费和转换前清除探活模板的预算，保证这些步骤也能识别字段缺省。
func setModelProbeQuestion(request dto.Request, question string) error {
	switch r := request.(type) {
	case *dto.GeneralOpenAIRequest:
		r.Messages[0].Content = question
		// Chat 有两种输出上限，省略两者才能保留模型自己的默认值。
		r.MaxTokens, r.MaxCompletionTokens = nil, nil
	case *dto.OpenAIResponsesRequest:
		// 题目可能包含换行和引号，沿用原生消息数组的 JSON 编码。
		input, err := common.Marshal([]dto.Message{{Role: "user", Content: question}})
		if err != nil {
			return err
		}
		r.Input = input
		r.MaxOutputTokens = nil
	case *dto.ClaudeRequest:
		// Messages 的通用探活模板自带一个很小的 max_tokens。
		r.Messages[0].Content = question
		r.MaxTokens = nil
	case *dto.GeminiChatRequest:
		// Gemini 把生成配置与用户的消息分开存放。
		r.Contents[0].Parts[0].Text = question
		r.GenerationConfig = dto.GeminiChatGenerationConfig{}
	default:
		// 新文本协议必须先实现写题逻辑，不能意外发送模板问候语。
		return fmt.Errorf("unsupported probe request %T", request)
	}
	return nil
}

// 适配器转换协议时可能补默认值，渠道覆写也能显式指定零值。
// 按实际发送的协议字段清理，只影响广场探测，不改写消息正文或路由标识。
func omitModelProbeGenerationParams(body []byte) ([]byte, error) {
	for _, field := range []string{
		// Chat、Responses 与 Messages 的输出上限及采样参数。
		"max_tokens", "max_completion_tokens", "max_output_tokens", "max_tokens_to_sample",
		"temperature", "top_p", "top_k", "frequency_penalty", "presence_penalty",
		// 停止词会提前结束答案，固定种子和词元偏置也会改变整数采样。
		"stop", "stop_sequences", "seed", "logit_bias",
		// Gemini 把采样、输出预算和停止条件放在同一个可选对象内。
		"generationConfig", "generation_config",
	} {
		var err error
		// 仅匹配顶层字段，避免操作同名消息内容或重编码其余 JSON。
		body, err = sjson.DeleteBytes(body, field)
		if err != nil {
			return nil, fmt.Errorf("omit probe parameter %s: %w", field, err)
		}
	}
	return body, nil
}

// 只取第一候选的可见文本，角色、推理、工具参数和用量都不属于回答。
// 不修剪首尾空格，避免改变 ModelTrace 所需的原始字符序列。
func probeAnswer(body []byte, ep constant.EndpointType, stream bool) (string, error) {
	var text strings.Builder
	// 同一上游可能经网关转换协议，此处以本次请求选择的客户端协议读取字段。
	root := gjson.ParseBytes(body)
	switch ep {
	case constant.EndpointTypeOpenAI:
		var message dto.Message
		// 兼容字符串 content 和内容块数组，共用 Chat DTO 的可见文本规则。
		// 只取第一个独立候选。拼接多个候选会制造实际没有生成过的数字串。
		if raw := root.Get("choices.0.message"); raw.Exists() {
			if err := common.UnmarshalJsonStr(raw.Raw, &message); err != nil {
				return "", errors.New("Response failed")
			}
			text.WriteString(message.StringContent())
		}
	case constant.EndpointTypeOpenAIResponse:
		// 流式与非流式最终都恢复为同一 DTO，使消息筛选遵循统一语义。
		var response dto.OpenAIResponsesResponse
		if stream {
			// Codex 使用 Responses SSE。适配器发送的正文可能只存在于增量帧，
			// 也可能只存在于终帧；复用网关缓冲器避免把两种来源重复拼接。
			acc := relayconvert.NewResponsesBufferedAccumulator()
			// 即使已收到正文，若未收到终帧也可能只是半截挑战答案。
			complete := false
			// 既有 SSE writer 每个 data 行对应一个 JSON 事件，注释、事件名与空行不含正文。
			for line := range bytes.SplitSeq(body, []byte{'\n'}) {
				payload, ok := bytes.CutPrefix(bytes.TrimSpace(line), []byte("data:"))
				// 仅去掉 SSE 帧外的空白，不触碰 JSON 字符串内部的空格或换行。
				payload = bytes.TrimSpace(payload)
				if !ok || len(payload) == 0 || bytes.Equal(payload, []byte("[DONE]")) {
					continue
				}
				// 无法解析的事件可能导致丢字；不能跳过坏帧并报告完整回答。
				var event dto.ResponsesStreamResponse
				if err := common.Unmarshal(payload, &event); err != nil {
					return "", errors.New("Incomplete response stream")
				}
				// 缓冲器按输出项与内容类型合并，保证推理增量不进入正文。
				acc.ProcessEvent(&event)
				switch event.Type {
				// 服务端已报告失败或不完整，即使此前有 delta 也不能计为正常返回。
				case "response.failed", "response.error", "response.incomplete":
					return "", errors.New("Response failed")
				case "response.completed", "response.done":
					// 仅带有响应对象的完成事件可作为终点；空事件不会验证先前数据。
					if event.Response != nil {
						response = *event.Response
						complete = true
					}
				}
			}
			if !complete {
				return "", errors.New("Incomplete response stream")
			}
			// 完整终帧优先。仅当终帧缺少输出时，才从缓冲区恢复回答。
			acc.SupplementResponseOutput(&response) // 同一段文字不会同时计入 delta 和终帧。
		} else if err := common.Unmarshal(body, &response); err != nil {
			return "", errors.New("Response failed")
		}
		// 终帧的 status 仍可能表示失败；工具或 reasoning 输出不能充当回答。
		if status := gjson.ParseBytes(response.Status).String(); status != "" && status != "completed" {
			return "", errors.New("Response failed")
		}
		// 网关已有提取器负责区分 assistant、user、工具输出和 reasoning。
		text.WriteString(service.ExtractOutputTextFromResponses(&response))
	case constant.EndpointTypeAnthropic:
		// Claude 的 content 可能同时包含 thinking 与 text 块，需保留各文本块的先后次序。
		for _, part := range root.Get("content").Array() {
			if part.Get("type").String() == "text" {
				text.WriteString(part.Get("text").String())
			}
		}
	case constant.EndpointTypeGemini:
		// Gemini 的思考块同样有 text 字段，需根据 thought 标识排除。
		for _, part := range root.Get("candidates.0.content.parts").Array() {
			if !part.Get("thought").Bool() {
				text.WriteString(part.Get("text").String())
			}
		}
	}
	// 纯空白只用于判空。有效回答返回未修剪的字符串，以保留前导空格和换行。
	if strings.TrimSpace(text.String()) == "" {
		return "", errors.New("Empty model answer")
	}
	return text.String(), nil // 不改写数字、小数点或其他可见字符。
}
