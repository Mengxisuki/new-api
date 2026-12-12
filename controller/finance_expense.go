package controller

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg" // 注册 JPEG 解码器，供统一解码入口识别手机照片。
	_ "image/png"  // 截图通常为 PNG，需要保留透明通道。
	"io"
	"mime/multipart"
	"net/http"
	"strconv"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	_ "golang.org/x/image/webp" // 注册 WebP 解码器，与浏览器选择器的格式一致。
	"gorm.io/gorm"
)

// FinanceExpenseInput 是支出台账写入合同；操作人来自登录会话，不从请求体读取。
type FinanceExpenseInput struct {
	Kind                  string `json:"kind"`
	Title                 string `json:"title"`
	AmountCents           int64  `json:"amount_cents"`
	OccurredAt            int64  `json:"occurred_at"`
	CoverageStart         int64  `json:"coverage_start"`
	CoverageEnd           int64  `json:"coverage_end"`
	RemainingBalanceCents int64  `json:"remaining_balance_cents"`
	ReceivableCents       int64  `json:"receivable_cents"` // 仅代充值：客户应付金额（分）。
	RechargeAccount       string `json:"recharge_account"` // 仅代充值：被充值的账号。
	Handler               string `json:"handler"`          // 仅代充值：办理人。
	Note                  string `json:"note"`
}

// GetFinanceExpenses 返回指定期间的现金支出和成本支出，失败时不返回零值假数据。
func GetFinanceExpenses(c *gin.Context) {
	// 查询范围与总览保持同一秒级左闭右开合同，避免两个看板期间不一致。
	start, end, ok := parseFinanceExpenseRange(c)
	if !ok {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	result, err := model.GetFinanceExpenseSummary(start, end)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, result)
}

// 字节上限与前端选择器、主库二进制列的容量约定一致。
const financeExpenseImageMaxBytes = 5 << 20

// bindFinanceExpense 解析支出和同次提交的图片。已有记录仍接受不含图片的 JSON 修改。
// 表单同一请求内携带 JSON 业务字段和文件，任一校验失败均不写入台账。
func bindFinanceExpense(c *gin.Context) (model.FinanceExpense, error) {
	var input FinanceExpenseInput // 只接受允许修改的业务字段。
	expense := model.FinanceExpense{}
	invalid := common.NewMessage("Invalid parameters") // 格式错误按控制台消息键翻译。

	// 文件和文本共享总预算，即使未提供 Content-Length 也能按实际字节限流。
	// 额外额度容纳 5000 字备注、其他字段和 multipart 边界。
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, financeExpenseImageMaxBytes+(128<<10))
	if c.ContentType() == "multipart/form-data" {
		// 合法单图可直接留在内存，异常多文件仍受整个请求的上限约束。
		if err := c.Request.ParseMultipartForm(financeExpenseImageMaxBytes); err != nil {
			return expense, invalid
		}
		form := c.Request.MultipartForm // 直接取请求体，排除同名查询参数。
		defer form.RemoveAll()          // 解析器落盘的临时文件仅在本次绑定期间使用。
		// 只解析固定字段，避免请求提供数据库编号、图片类型或派生的有图标记。
		// 业务字段沿用原 JSON 数值类型，金额仍须是整数分。
		fields, files := form.Value["expense"], form.File["payment_image"]
		// 同名字段重复时无法确定文件对应哪份业务数据，整次拒绝。
		if len(fields) != 1 || common.UnmarshalJsonStr(fields[0], &input) != nil {
			return expense, invalid
		}
		// 携带文件的请求一律使用 multipart，缺图修改走原有 JSON 接口。
		// 拒绝错误的字段名，避免替换图片时把选错文件的请求当成普通修改。
		if len(form.File) != 1 || len(files) != 1 {
			return expense, common.NewMessage("Please upload a payment image")
		}
		data, mimeType, err := readFinanceExpenseImage(files[0])
		if err != nil {
			return expense, err
		}
		expense.PaymentImage, expense.PaymentImageMIME = data, mimeType
	} else if err := c.ShouldBindJSON(&input); err != nil { // 旧客户端提交的无图新建由模型统一拒绝。
		return expense, invalid
	}
	// 两种请求共用同一份业务字段映射，图片仅来源于已验证的文件。
	expense.Kind, expense.Title, expense.AmountCents = input.Kind, input.Title, input.AmountCents
	expense.OccurredAt, expense.CoverageStart, expense.CoverageEnd = input.OccurredAt, input.CoverageStart, input.CoverageEnd
	expense.RemainingBalanceCents, expense.Note = input.RemainingBalanceCents, input.Note
	expense.ReceivableCents, expense.RechargeAccount, expense.Handler = input.ReceivableCents, input.RechargeAccount, input.Handler
	return expense, nil
}

// CreateFinanceExpense 登记支出。图片和已验证的业务字段作为同一行写入主库。
func CreateFinanceExpense(c *gin.Context) {
	input, err := bindFinanceExpense(c) // 图片错误先于任何数据库写入返回。
	if err != nil {
		common.ApiError(c, err)
		return
	}
	// 不拆成建单和追加附件两个请求，防止上传失败后留下无图支出。
	expense, err := model.CreateFinanceExpense(input)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, expense)
}

// ConsumeFinanceExpenseBalance 用当前剩余余额登记充值采购消耗，操作不可回退。
func ConsumeFinanceExpenseBalance(c *gin.Context) {
	// 路径编号必须是正整数，防止把任意字符串带入查询条件。
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil || id <= 0 {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	var input struct {
		RemainingBalanceCents int64 `json:"remaining_balance_cents"`
		ConsumedAt            int64 `json:"consumed_at"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	if input.ConsumedAt == 0 {
		// 未提供历史发生时间时使用服务器时间，保证默认记录可追溯。
		input.ConsumedAt = common.GetTimestamp()
	}
	expense, err := model.ConsumeFinanceExpenseBalance(id, input.RemainingBalanceCents, input.ConsumedAt)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, expense)
}

// financeExpenseID 解析路径中的支出编号；非正整数直接拒绝，不带入查询条件。
func financeExpenseID(c *gin.Context) (int, bool) {
	id, err := strconv.Atoi(c.Param("id"))
	return id, err == nil && id > 0
}

// financeExpenseAuditParams 只记录定位与核对所需的业务字段，不写入被充值账号等客户资料。
func financeExpenseAuditParams(expense *model.FinanceExpense) map[string]any {
	return map[string]any{"id": expense.ID, "kind": expense.Kind, "title": expense.Title, "amount_cents": expense.AmountCents}
}

// UpdateFinanceExpense 由 Root 修正一笔支出；路由层已限制 Root 与网页会话，业务校验与新建一致。
func UpdateFinanceExpense(c *gin.Context) {
	id, ok := financeExpenseID(c)
	if !ok {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	input, err := bindFinanceExpense(c)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	expense, err := model.UpdateFinanceExpense(id, input)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	// 写明修改后的类型、名称和金额，审计日志里能直接看出改成了什么。
	recordManageAudit(c, "finance.expense_update", financeExpenseAuditParams(expense))
	common.ApiSuccess(c, expense)
}

// DeleteFinanceExpense 由 Root 删除一笔误登记的支出及其余额消耗流水，操作不可恢复。
func DeleteFinanceExpense(c *gin.Context) {
	id, ok := financeExpenseID(c)
	if !ok {
		common.ApiErrorT(c, "Invalid parameters")
		return
	}
	expense, err := model.DeleteFinanceExpense(id)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	// 删除后数据库里已没有原记录，审计参数是唯一能追溯“删了哪一笔”的证据。
	recordManageAudit(c, "finance.expense_delete", financeExpenseAuditParams(expense))
	common.ApiSuccess(c, nil)
}

// readFinanceExpenseImage 验证真实内容和解码开销，存储原图以保留凭证清晰度。
func readFinanceExpenseImage(header *multipart.FileHeader) ([]byte, string, error) {
	invalid := common.NewMessage("Choose a valid PNG, JPEG or WebP image up to 5 MiB")
	if header.Size == 0 || header.Size > financeExpenseImageMaxBytes { // 文件名存在不代表有实际内容。
		return nil, "", invalid
	}
	// 文件头的大小用于提前拒绝。实际读取也留一字节检测超限。
	file, err := header.Open() // 仅打开请求解析器生成的文件对象。
	if err != nil {
		return nil, "", err
	}
	defer file.Close() // 不管文件来自内存还是临时目录，都在绑定阶段释放。
	data, err := io.ReadAll(io.LimitReader(file, financeExpenseImageMaxBytes+1))
	if err != nil {
		return nil, "", err
	}
	// 付款截图可能来自移动端，文件后缀和浏览器声明均不能决定下载类型。
	mimeType := http.DetectContentType(data)
	if len(data) > financeExpenseImageMaxBytes || financeExpenseImageExtension(mimeType) == "" {
		return nil, "", invalid
	}
	// 先验尺寸再完整解码，既拒绝过大的像素缓冲，也拒绝只有合法文件头的损坏图片。
	// 单边上限限制极长截图，总像素上限约束解码内存，两项独立检查。
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width <= 0 || config.Height <= 0 ||
		config.Width > 8192 || config.Height > 8192 || config.Width*config.Height > 24_000_000 {
		return nil, "", common.NewMessage("Payment image dimensions are invalid or too large")
	}
	// 解码只用于确认图片完整，保存原始字节以免再次压缩模糊小字。
	if _, _, err := image.Decode(bytes.NewReader(data)); err != nil { // 截断的 PNG 可能通过尺寸检查。
		return nil, "", invalid
	}
	return data, mimeType, nil
}

// financeExpenseImageExtension 统一上传格式白名单和下载后缀。只使用经内容识别的 MIME。
func financeExpenseImageExtension(mimeType string) string {
	switch mimeType {
	case "image/png":
		return "png"
	case "image/jpeg": // 统一使用短后缀，避免依赖原始文件名。
		return "jpg"
	case "image/webp":
		return "webp"
	default:
		return ""
	}
}

// DownloadFinanceExpensePaymentImage 仅供已通过财务读取权限校验的网页会话调用。
func DownloadFinanceExpensePaymentImage(c *gin.Context) {
	c.Header("Cache-Control", "private, no-store") // 付款凭证不能进入共享缓存。
	id, ok := financeExpenseID(c)
	if !ok {
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	// 按支出主键读取，删除支出后同一地址自然失效。
	data, mimeType, err := model.GetFinanceExpensePaymentImage(id)
	// 数据库故障应向调用方报告，不能解释为历史支出缺图。
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		common.ApiError(c, err)
		return
	}
	extension := financeExpenseImageExtension(mimeType) // 未知类型不会作为二进制附件返回。
	// 历史无图、已删除支出或无有效附件都返回 404。
	if errors.Is(err, gorm.ErrRecordNotFound) || len(data) == 0 || extension == "" {
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	// 下载名只使用支出编号，避免把账号或付款人带进文件名。
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Disposition", fmt.Sprintf("attachment; filename=expense-%d.%s", id, extension))
	c.Data(http.StatusOK, mimeType, data) // 客户端直接接收 Blob，省去 Base64 开销。
}

func parseFinanceExpenseRange(c *gin.Context) (int64, int64, bool) {
	// 结束时间限制在四位年份范围内，且跨度复用财务总览的 366 天上限。
	start, e1 := strconv.ParseInt(c.Query("start"), 10, 64)
	end, e2 := strconv.ParseInt(c.Query("end"), 10, 64)
	return start, end, e1 == nil && e2 == nil && start > 0 && end > start && end <= 253402300800 && end-start <= model.FinanceOverviewMaxDays*86400
}
