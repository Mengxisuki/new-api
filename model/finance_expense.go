package model

import (
	"errors"
	"math"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

// 支出类型决定成本口径：订阅按覆盖日摊销，充值采购按余额消耗，其他支出和代充值按发生日计入。
const (
	FinanceExpenseSubscription    = "subscription"
	FinanceExpenseRecharge        = "recharge"
	FinanceExpenseOther           = "other"
	FinanceExpenseAccountRecharge = "account_recharge" // 为客户办理代充值时向上游付出的钱。
)

// FinanceExpense 是手工登记的采购或订阅支出主记录；金额均为人民币分。
// 充值的剩余余额只能通过余额接口减少，减少量会写入不可变消耗明细。
type FinanceExpense struct {
	ID                    int    `json:"id"`
	Kind                  string `json:"kind" gorm:"type:varchar(32);not null;index"`
	Title                 string `json:"title" gorm:"type:varchar(160);not null"`
	AmountCents           int64  `json:"amount_cents" gorm:"not null"`
	OccurredAt            int64  `json:"occurred_at" gorm:"not null;index"`
	CoverageStart         int64  `json:"coverage_start" gorm:"not null"`
	CoverageEnd           int64  `json:"coverage_end" gorm:"not null"`
	RemainingBalanceCents int64  `json:"remaining_balance_cents" gorm:"not null"`
	// 以下三项只属于代充值：Title 记套餐名、AmountCents 记实付。
	// 应收是客户该付给我们的钱，只用于和实付对比毛利，不计入收入（收入以代充值订单为准）。
	// 新增列带默认值，升级时已有支出行自动补 0 和空串，不需要回填。
	ReceivableCents int64  `json:"receivable_cents" gorm:"type:bigint;not null;default:0"`
	RechargeAccount string `json:"recharge_account" gorm:"type:varchar(254);default:''"` // 被充值的账号，例如客户邮箱。
	Handler         string `json:"handler" gorm:"type:varchar(64);default:''"`           // 办理人，记业务员或渠道名称。
	// 图片与支出一起写入和删除。旧记录允许空值，普通台账查询只取 MIME，不加载图片正文。
	PaymentImage     []byte `json:"-" gorm:"size:5242880"`     // 由各数据库驱动选择对应的二进制列类型。
	PaymentImageMIME string `json:"-" gorm:"type:varchar(32)"` // 类型来自文件内容，不接受前端直接指定。
	// 只向前端标记有无附件，附件内容经独立的财务读取接口返回。
	HasPaymentImage bool   `json:"has_payment_image" gorm:"-"`
	Note            string `json:"note" gorm:"type:text"`
	// BalanceLocked 不落库：充值采购一旦登记过余额消耗，类型、金额和剩余余额就不能再直接修改，
	// 否则已写入的消耗流水（前后余额快照）会和主记录对不上。读取汇总时由服务端填充。
	BalanceLocked bool  `json:"balance_locked" gorm:"-"`
	CreatedAt     int64 `json:"created_at" gorm:"autoCreateTime"`
	UpdatedAt     int64 `json:"updated_at" gorm:"autoUpdateTime"`
}

// FinanceExpenseConsumption 记录充值采购余额每次减少的差额，保证成本视图可按发生日追溯。
type FinanceExpenseConsumption struct {
	ID                 int   `json:"id"`
	ExpenseID          int   `json:"expense_id" gorm:"not null;index"`
	AmountCents        int64 `json:"amount_cents" gorm:"not null"`
	ConsumedAt         int64 `json:"consumed_at" gorm:"not null;index"`
	BalanceBeforeCents int64 `json:"balance_before_cents" gorm:"not null"`
	BalanceAfterCents  int64 `json:"balance_after_cents" gorm:"not null"`
	CreatedAt          int64 `json:"created_at" gorm:"autoCreateTime"`
}

// FinanceExpenseSummary 同时返回现金支出和按成本口径确认的支出，避免前端自行推算。
type FinanceExpenseSummary struct {
	Start     int64            `json:"start"`
	End       int64            `json:"end"`
	CashCents int64            `json:"cash_cents"`
	CostCents int64            `json:"cost_cents"`
	Items     []FinanceExpense `json:"items"`
}

// ValidateFinanceExpense 校验所有跨类型约束，防止负金额或倒置覆盖期进入账本。
// 每种类型只允许填写自己的专属字段，其他类型的专属字段必须为零值，避免口径混用。
func ValidateFinanceExpense(e FinanceExpense) error {
	if title := strings.TrimSpace(e.Title); title == "" || len([]rune(title)) > 160 || e.AmountCents <= 0 || e.OccurredAt <= 0 {
		return errors.New("Invalid parameters")
	}
	switch e.Kind {
	case FinanceExpenseSubscription, FinanceExpenseRecharge, FinanceExpenseOther, FinanceExpenseAccountRecharge:
	default:
		return errors.New("Invalid parameters")
	}
	if e.Kind == FinanceExpenseSubscription && (e.CoverageStart <= 0 || e.CoverageEnd <= e.CoverageStart) {
		return errors.New("Invalid parameters")
	}
	if e.Kind != FinanceExpenseSubscription && (e.CoverageStart != 0 || e.CoverageEnd != 0) {
		return errors.New("Invalid parameters")
	}
	if e.Kind == FinanceExpenseRecharge && (e.RemainingBalanceCents < 0 || e.RemainingBalanceCents > e.AmountCents) {
		return errors.New("Invalid parameters")
	}
	if e.Kind != FinanceExpenseRecharge && e.RemainingBalanceCents != 0 {
		return errors.New("Invalid parameters")
	}
	if e.Kind != FinanceExpenseAccountRecharge {
		// 非代充值不能携带应收、账号或办理人，防止这些数字被误读为其他支出的属性。
		if e.ReceivableCents != 0 || e.RechargeAccount != "" || e.Handler != "" {
			return errors.New("Invalid parameters")
		}
		return nil
	}
	// 代充值：应收可以为 0（赠送），但不能为负；账号和办理人必填，用于事后追溯。
	account, handler := strings.TrimSpace(e.RechargeAccount), strings.TrimSpace(e.Handler)
	if e.ReceivableCents < 0 || account == "" || len([]rune(account)) > 254 || handler == "" || len([]rune(handler)) > 64 {
		return errors.New("Invalid parameters")
	}
	return nil
}

// CreateFinanceExpense 创建支出主记录；充值采购可登记已知的初始剩余余额。
func CreateFinanceExpense(input FinanceExpense) (*FinanceExpense, error) {
	input.Title = strings.TrimSpace(input.Title)
	// 账号与办理人只去首尾空白后保存，便于按原样检索。
	input.RechargeAccount, input.Handler = strings.TrimSpace(input.RechargeAccount), strings.TrimSpace(input.Handler)
	if len([]rune(input.Note)) > 5000 {
		return nil, errors.New("Invalid parameters")
	}
	if err := ValidateFinanceExpense(input); err != nil {
		return nil, err
	}
	// 必填约束仅在创建时执行。历史无图支出依旧能更正字段和登记余额。
	// 图片正文与类型由上传入口配对提供，缺少任一项均无法供财务下载。
	if len(input.PaymentImage) == 0 || input.PaymentImageMIME == "" {
		return nil, common.NewMessage("Please upload a payment image")
	}
	input.HasPaymentImage = true // 新建响应无需为派生字段额外回查。
	if err := DB.Create(&input).Error; err != nil {
		return nil, err
	}
	return &input, nil
}

// ConsumeFinanceExpenseBalance 用余额差额确认充值采购成本，禁止回增或超过当前余额。
func ConsumeFinanceExpenseBalance(id int, remaining, consumedAt int64) (*FinanceExpense, error) {
	if id <= 0 || remaining < 0 || consumedAt <= 0 {
		return nil, errors.New("Invalid parameters")
	}
	var expense FinanceExpense
	err := DB.Transaction(func(tx *gorm.DB) error {
		// 余额核算只依赖金额和支出类型，跳过可能数 MiB 的凭证内容。
		if err := lockForUpdate(tx).Omit("PaymentImage").First(&expense, id).Error; err != nil {
			return err
		}
		if expense.Kind != FinanceExpenseRecharge || remaining > expense.RemainingBalanceCents {
			return errors.New("Invalid parameters")
		}
		delta := expense.RemainingBalanceCents - remaining
		if delta == 0 {
			return nil
		}
		entry := FinanceExpenseConsumption{ExpenseID: id, AmountCents: delta, ConsumedAt: consumedAt, BalanceBeforeCents: expense.RemainingBalanceCents, BalanceAfterCents: remaining}
		if err := tx.Create(&entry).Error; err != nil {
			return err
		}
		if err := tx.Model(&expense).Updates(map[string]any{"remaining_balance_cents": remaining, "updated_at": common.GetTimestamp()}).Error; err != nil {
			return err
		}
		expense.RemainingBalanceCents = remaining
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &expense, nil
}

// errFinanceExpenseBalanceLocked 是面向管理员的可翻译提示，前端按英文键本地化。
var errFinanceExpenseBalanceLocked = common.NewMessage("This top-up already has balance updates, so its type, amount and remaining balance cannot be changed")

// UpdateFinanceExpense 由 Root 修正一笔支出的全部业务字段；校验规则与新建完全一致。
// 已有余额消耗流水的充值采购只允许改名称、付款日、图片和备注，避免主记录与流水快照矛盾。
// 行锁保证与并发的余额更新串行，不会出现“刚登记消耗、随即被改成别的金额”的竞态。
func UpdateFinanceExpense(id int, input FinanceExpense) (*FinanceExpense, error) {
	if id <= 0 || len([]rune(input.Note)) > 5000 {
		return nil, errors.New("Invalid parameters")
	}
	input.Title = strings.TrimSpace(input.Title)
	input.RechargeAccount, input.Handler = strings.TrimSpace(input.RechargeAccount), strings.TrimSpace(input.Handler)
	if err := ValidateFinanceExpense(input); err != nil {
		return nil, err
	}
	var expense FinanceExpense
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).Omit("PaymentImage").First(&expense, id).Error; err != nil {
			return err // 记录不存在时返回可见错误，提示页面已过期。
		}
		if expense.Kind == FinanceExpenseRecharge {
			var consumed int64
			if err := tx.Model(&FinanceExpenseConsumption{}).Where("expense_id = ?", id).Count(&consumed).Error; err != nil {
				return err
			}
			locked := input.Kind != expense.Kind || input.AmountCents != expense.AmountCents || input.RemainingBalanceCents != expense.RemainingBalanceCents
			if consumed > 0 && locked {
				return errFinanceExpenseBalanceLocked
			}
		}
		// 使用字段映射整体覆盖，确保把某项改回 0 或空串时也会写入，而不是被零值跳过。
		updates := map[string]any{
			"kind": input.Kind, "title": input.Title, "amount_cents": input.AmountCents,
			"occurred_at": input.OccurredAt, "coverage_start": input.CoverageStart, "coverage_end": input.CoverageEnd,
			"remaining_balance_cents": input.RemainingBalanceCents, "receivable_cents": input.ReceivableCents,
			"recharge_account": input.RechargeAccount, "handler": input.Handler, "note": input.Note,
			"updated_at": common.GetTimestamp(),
		}
		// Root 可以补传或替换图片。未选文件时保留现有附件，历史缺图记录仍可修改。
		if len(input.PaymentImage) != 0 {
			updates["payment_image"], updates["payment_image_mime"] = input.PaymentImage, input.PaymentImageMIME
		}
		if err := tx.Model(&FinanceExpense{}).Where("id = ?", id).Updates(updates).Error; err != nil {
			return err
		}
		return tx.Omit("PaymentImage").First(&expense, id).Error // 回读最终落库值，返回给前端与审计。
	})
	if err != nil {
		return nil, err
	}
	return &expense, nil
}

// DeleteFinanceExpense 由 Root 删除一笔误登记的支出，连同它的余额消耗流水一起删除，
// 不留下指向不存在主记录的孤儿流水。返回被删除的记录，供审计日志写明删了什么。
func DeleteFinanceExpense(id int) (*FinanceExpense, error) {
	if id <= 0 {
		return nil, errors.New("Invalid parameters")
	}
	var expense FinanceExpense
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).Omit("PaymentImage").First(&expense, id).Error; err != nil {
			return err
		}
		if err := tx.Where("expense_id = ?", id).Delete(&FinanceExpenseConsumption{}).Error; err != nil {
			return err
		}
		return tx.Delete(&FinanceExpense{}, id).Error
	})
	if err != nil {
		return nil, err
	}
	return &expense, nil
}

// GetFinanceExpensePaymentImage 仅在授权用户主动下载时读取图片正文。
func GetFinanceExpensePaymentImage(id int) ([]byte, string, error) {
	var expense FinanceExpense
	err := DB.Select("payment_image", "payment_image_mime").First(&expense, id).Error
	return expense.PaymentImage, expense.PaymentImageMIME, err
}

// AfterFind 根据已选出的图片类型填充接口标识，也能识别历史无附件的数据。
func (e *FinanceExpense) AfterFind(_ *gorm.DB) error {
	e.HasPaymentImage = e.PaymentImageMIME != ""
	return nil
}

// GetFinanceExpenseSummary 返回现金视图和成本视图；订阅成本按重叠天数线性摊销。
func GetFinanceExpenseSummary(start, end int64) (*FinanceExpenseSummary, error) {
	if start <= 0 || end <= start {
		return nil, errors.New("Invalid parameters")
	}
	var items []FinanceExpense
	if err := DB.Omit("PaymentImage").Where("occurred_at < ? AND (kind <> ? OR coverage_end > ?)", end, FinanceExpenseSubscription, start).Order("occurred_at DESC, id DESC").Find(&items).Error; err != nil {
		return nil, err
	}
	result := &FinanceExpenseSummary{Start: start, End: end, Items: items}
	// 一次查出哪些充值采购已有消耗流水，供前端编辑时锁定金额与余额；不在循环里逐条查询。
	var rechargeIDs, lockedIDs []int
	for _, item := range items {
		if item.Kind == FinanceExpenseRecharge {
			rechargeIDs = append(rechargeIDs, item.ID)
		}
	}
	if len(rechargeIDs) > 0 {
		if err := DB.Model(&FinanceExpenseConsumption{}).Where("expense_id IN ?", rechargeIDs).Distinct().Pluck("expense_id", &lockedIDs).Error; err != nil {
			return nil, err
		}
	}
	for i := range items {
		items[i].BalanceLocked = slices.Contains(lockedIDs, items[i].ID)
	}
	for i := range items {
		item := &items[i]
		if item.OccurredAt >= start && item.OccurredAt < end {
			result.CashCents += item.AmountCents
		}
		switch item.Kind {
		case FinanceExpenseSubscription:
			overlapStart, overlapEnd := maxInt64(start, item.CoverageStart), minInt64(end, item.CoverageEnd)
			if overlapEnd > overlapStart {
				days := (item.CoverageEnd - item.CoverageStart) / 86400
				if days > 0 {
					result.CostCents += int64(math.Round(float64(item.AmountCents) * float64((overlapEnd-overlapStart)/86400) / float64(days)))
				}
			}
		case FinanceExpenseRecharge:
			var consumed int64
			if err := DB.Model(&FinanceExpenseConsumption{}).Where("expense_id = ? AND consumed_at >= ? AND consumed_at < ?", item.ID, start, end).Select("COALESCE(SUM(amount_cents), 0)").Scan(&consumed).Error; err != nil {
				return nil, err
			}
			result.CostCents += consumed
		case FinanceExpenseOther, FinanceExpenseAccountRecharge:
			// 一次性支出：付款当天即全部用掉，代充值的实付也按此口径计入成本。
			if item.OccurredAt >= start && item.OccurredAt < end {
				result.CostCents += item.AmountCents
			}
		}
	}
	result.Items = items
	return result, nil
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
func minInt64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}
