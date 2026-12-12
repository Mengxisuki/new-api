package model

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/schema"
)

// 第四期核心回归：现金按购买日、订阅成本按覆盖日、充值成本按余额差额分别统计。
func TestFinanceExpenseSummaryAndBalanceConsumption(t *testing.T) {
	// 使用独立内存库，避免测试污染全局业务数据和其他财务用例。
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	previousDB, previousType := DB, common.MainDatabaseType()
	DB = db
	common.SetMainDatabaseType(common.DatabaseTypeSQLite)
	t.Cleanup(func() { DB = previousDB; common.SetMainDatabaseType(previousType) })
	require.NoError(t, db.AutoMigrate(&FinanceExpense{}, &FinanceExpenseConsumption{}))
	const day = int64(1800000000)
	// 业务字段完整的无图支出也应被拒绝，防止绕过 HTTP 入口创建。
	_, err = CreateFinanceExpense(FinanceExpense{Kind: FinanceExpenseOther, Title: "域名", AmountCents: 100, OccurredAt: day})
	require.ErrorContains(t, err, "Please upload a payment image")
	// 订阅覆盖 30 天，单日成本为 100 分；充值采购初始余额为 100 元。
	subscription, err := CreateFinanceExpense(FinanceExpense{Kind: FinanceExpenseSubscription, Title: "模型订阅", AmountCents: 3000, OccurredAt: day, CoverageStart: day, CoverageEnd: day + 30*86400, PaymentImage: []byte("subscription"), PaymentImageMIME: "image/png"})
	require.NoError(t, err)
	recharge, err := CreateFinanceExpense(FinanceExpense{Kind: FinanceExpenseRecharge, Title: "采购余额", AmountCents: 10000, OccurredAt: day, RemainingBalanceCents: 10000, PaymentImage: []byte("recharge"), PaymentImageMIME: "image/png"})
	require.NoError(t, err)
	_, err = ConsumeFinanceExpenseBalance(recharge.ID, 7000, day+86400)
	require.NoError(t, err)
	result, err := GetFinanceExpenseSummary(day+86400, day+2*86400)
	require.NoError(t, err)
	require.EqualValues(t, 0, result.CashCents)
	require.EqualValues(t, 100+3000, result.CostCents)
	_, err = ConsumeFinanceExpenseBalance(recharge.ID, 8000, day+2*86400)
	// 余额只能下降，回增必须拒绝且不能写入第二条反向流水。
	require.Error(t, err)
	require.Len(t, result.Items, 2)
	require.Contains(t, []int{result.Items[0].ID, result.Items[1].ID}, subscription.ID)
}

// 升级前的支出主表结构：不含代充值专属列，用来模拟已上线版本创建的数据库。
type legacyFinanceExpense struct {
	ID                    int    `gorm:"primaryKey"`
	Kind                  string `gorm:"type:varchar(32);not null;index"`
	Title                 string `gorm:"type:varchar(160);not null"`
	AmountCents           int64  `gorm:"not null"`
	OccurredAt            int64  `gorm:"not null;index"`
	CoverageStart         int64  `gorm:"not null"`
	CoverageEnd           int64  `gorm:"not null"`
	RemainingBalanceCents int64  `gorm:"not null"`
	Note                  string `gorm:"type:text"`
	CreatedAt             int64  `gorm:"autoCreateTime"`
	UpdatedAt             int64  `gorm:"autoUpdateTime"`
}

// 代充值支出：旧库升级两次后旧行保留且新列补零值；实付按付款日计入现金与成本，应收不计入任何合计；
// 专属字段只允许代充值使用；Root 修改沿用新建校验，已有消耗流水的充值采购锁定金额与余额，删除连带清理流水。
// SQLite 必跑，MySQL/PostgreSQL 通过 TEST_MYSQL_DSN / TEST_POSTGRES_DSN 指向隔离实例。
func TestFinanceExpenseAccountRechargeAndRootEditsAcrossDialects(t *testing.T) {
	for _, dialect := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(dialect, func(t *testing.T) {
			var driver gorm.Dialector
			switch dialect {
			case "sqlite":
				driver = sqlite.Open(filepath.Join(t.TempDir(), "expense.db"))
			case "mysql":
				if os.Getenv("TEST_MYSQL_DSN") == "" { // 缺库明确跳过，不能冒充已完成该方言验证。
					t.Skip("TEST_MYSQL_DSN is not configured")
				}
				driver = mysql.Open(os.Getenv("TEST_MYSQL_DSN"))
			case "postgres":
				if os.Getenv("TEST_POSTGRES_DSN") == "" {
					t.Skip("TEST_POSTGRES_DSN is not configured")
				}
				driver = postgres.Open(os.Getenv("TEST_POSTGRES_DSN"))
			}
			// 专用表前缀隔离测试数据，结束时只删除本测试建立的表。
			db, err := gorm.Open(driver, &gorm.Config{NamingStrategy: schema.NamingStrategy{TablePrefix: "acct_rch_"}})
			require.NoError(t, err)
			sqlDB, err := db.DB()
			require.NoError(t, err)
			previousDB, previousMain, previousLog := DB, common.MainDatabaseType(), common.LogDatabaseType()
			DB = db
			common.SetDatabaseTypes(common.DatabaseType(dialect), common.DatabaseType(dialect))
			t.Cleanup(func() {
				assert.NoError(t, db.Migrator().DropTable(&FinanceExpense{}, &FinanceExpenseConsumption{}))
				DB = previousDB
				common.SetDatabaseTypes(previousMain, previousLog)
				assert.NoError(t, sqlDB.Close())
			})
			require.NoError(t, db.Migrator().DropTable(&FinanceExpense{}, &FinanceExpenseConsumption{}))
			var version string
			versionQuery := "SELECT version()"
			if dialect == "sqlite" {
				versionQuery = "SELECT sqlite_version()"
			}
			require.NoError(t, db.Raw(versionQuery).Scan(&version).Error)
			t.Logf("database version: %s", version)

			// 全新库连续迁移两次，并确认附件字段可由真实数据库读写。
			require.NoError(t, db.AutoMigrate(&FinanceExpense{}, &FinanceExpenseConsumption{}))
			// 记录第二轮真实 DDL，避免仅检查迁移返回值而漏掉重复改表。
			freshRecorder := &migrationSQLRecorder{}
			require.NoError(t, db.Session(&gorm.Session{Logger: freshRecorder}).AutoMigrate(&FinanceExpense{}, &FinanceExpenseConsumption{}))
			assert.Empty(t, freshRecorder.schemaMutations())
			require.NoError(t, db.Migrator().DropTable(&FinanceExpense{}, &FinanceExpenseConsumption{}))

			// 准备：用旧结构建表并写入一笔已有的其他支出，再按新模型连续迁移两次验证幂等。
			const day = int64(1800000000)
			// 旧结构写入正式模型的表名（含测试前缀），保证升级作用在同一张表上。
			stmt := &gorm.Statement{DB: db}
			require.NoError(t, stmt.Parse(&FinanceExpense{}))
			require.NoError(t, db.Table(stmt.Schema.Table).AutoMigrate(&legacyFinanceExpense{}))
			legacy := legacyFinanceExpense{Kind: FinanceExpenseOther, Title: "域名", AmountCents: 800, OccurredAt: day}
			require.NoError(t, db.Table(stmt.Schema.Table).Create(&legacy).Error)
			require.NoError(t, db.AutoMigrate(&FinanceExpense{}, &FinanceExpenseConsumption{}))
			// 第二次迁移不得再改表：列默认值若被方言规范化成不同写法，会导致每次启动重复 ALTER。
			recorder := &migrationSQLRecorder{}
			require.NoError(t, db.Session(&gorm.Session{Logger: recorder}).AutoMigrate(&FinanceExpense{}, &FinanceExpenseConsumption{}))
			assert.Empty(t, recorder.schemaMutations())
			var upgraded FinanceExpense
			require.NoError(t, db.First(&upgraded, legacy.ID).Error)
			assert.Equal(t, "域名", upgraded.Title)
			assert.Zero(t, upgraded.ReceivableCents) // 旧行由列默认值补零，不需要回填脚本。
			assert.Empty(t, upgraded.RechargeAccount)
			assert.Empty(t, upgraded.Handler)
			assert.False(t, upgraded.HasPaymentImage) // 升级前的支出仍然能读，且不会凭空出现图片。

			// 代充值：实付 120 元，应收 150 元；账号和办理人保存时去掉首尾空白。
			// 模型层接收已验证的二进制；这里用超过 64 KiB 的数据验证 MySQL 列容量。
			paymentImage := make([]byte, 128<<10)
			paymentImage[0] = 0xff // 混入非 UTF-8 字节，验证驱动按二进制保存。
			created, err := CreateFinanceExpense(FinanceExpense{
				Kind: FinanceExpenseAccountRecharge, Title: "ChatGPT Plus 月付", AmountCents: 12000, OccurredAt: day,
				ReceivableCents: 15000, RechargeAccount: "  buyer@example.com ", Handler: " 小王 ",
				PaymentImage: paymentImage, PaymentImageMIME: "image/png",
			})
			require.NoError(t, err)
			var stored FinanceExpense
			require.NoError(t, db.First(&stored, created.ID).Error)
			assert.Equal(t, "buyer@example.com", stored.RechargeAccount)
			assert.Equal(t, "小王", stored.Handler)
			assert.EqualValues(t, 15000, stored.ReceivableCents)

			// 汇总：现金与成本都只含两笔实付（800 + 12000），应收 15000 不计入。
			summary, err := GetFinanceExpenseSummary(day, day+86400)
			require.NoError(t, err)
			assert.EqualValues(t, 12800, summary.CashCents)
			assert.EqualValues(t, 12800, summary.CostCents)
			require.NotEmpty(t, summary.Items)
			assert.True(t, summary.Items[0].HasPaymentImage)
			assert.Empty(t, summary.Items[0].PaymentImage) // 常规列表不从数据库取大字段。
			// 独立读取时必须能取回完整字节，排除静默截断。
			data, mime, err := GetFinanceExpensePaymentImage(created.ID)
			require.NoError(t, err)
			assert.Equal(t, "image/png", mime)
			assert.Equal(t, paymentImage, data)

			// 校验：代充值缺账号、缺办理人或应收为负时拒绝；其他类型不能携带代充值专属字段。
			for name, invalid := range map[string]FinanceExpense{
				"missing account":     {Kind: FinanceExpenseAccountRecharge, Title: "套餐", AmountCents: 1, OccurredAt: day, Handler: "小王"},
				"missing handler":     {Kind: FinanceExpenseAccountRecharge, Title: "套餐", AmountCents: 1, OccurredAt: day, RechargeAccount: "a@b.c"},
				"negative receivable": {Kind: FinanceExpenseAccountRecharge, Title: "套餐", AmountCents: 1, OccurredAt: day, RechargeAccount: "a@b.c", Handler: "小王", ReceivableCents: -1},
				"other with account":  {Kind: FinanceExpenseOther, Title: "其他", AmountCents: 1, OccurredAt: day, RechargeAccount: "a@b.c"},
			} {
				invalid.PaymentImage, invalid.PaymentImageMIME = paymentImage, "image/png" // 隔离业务错误与缺图错误。
				_, err := CreateFinanceExpense(invalid)
				assert.Error(t, err, name)
			}

			// Root 修改：代充值改成“其他”时专属字段一并清空；把应收改回 0 这类零值也必须写入。
			edited, err := UpdateFinanceExpense(created.ID, FinanceExpense{Kind: FinanceExpenseOther, Title: "改为其他", AmountCents: 13000, OccurredAt: day})
			require.NoError(t, err)
			assert.Equal(t, FinanceExpenseOther, edited.Kind)
			assert.EqualValues(t, 13000, edited.AmountCents)
			assert.Zero(t, edited.ReceivableCents)
			assert.Empty(t, edited.RechargeAccount)
			assert.True(t, edited.HasPaymentImage) // 修改不选新图时保留附件。
			// 修改同样走新建校验：其他类型不能带代充值账号；不存在的编号返回错误。
			_, err = UpdateFinanceExpense(created.ID, FinanceExpense{Kind: FinanceExpenseOther, Title: "x", AmountCents: 1, OccurredAt: day, RechargeAccount: "a@b.c"})
			assert.Error(t, err)
			_, err = UpdateFinanceExpense(999999, FinanceExpense{Kind: FinanceExpenseOther, Title: "x", AmountCents: 1, OccurredAt: day})
			assert.ErrorIs(t, err, gorm.ErrRecordNotFound)

			// 已登记余额消耗的充值采购：可以改名称和备注，但不能改类型、金额或剩余余额。
			recharge, err := CreateFinanceExpense(FinanceExpense{Kind: FinanceExpenseRecharge, Title: "采购", AmountCents: 10000, OccurredAt: day, RemainingBalanceCents: 10000, PaymentImage: []byte("recharge"), PaymentImageMIME: "image/png"})
			require.NoError(t, err)
			_, err = ConsumeFinanceExpenseBalance(recharge.ID, 6000, day+3600)
			require.NoError(t, err)
			locked, err := GetFinanceExpenseSummary(day, day+86400)
			require.NoError(t, err)
			for _, item := range locked.Items {
				assert.Equal(t, item.ID == recharge.ID, item.BalanceLocked, item.Title) // 只有这一笔被锁定。
			}
			renamed, err := UpdateFinanceExpense(recharge.ID, FinanceExpense{Kind: FinanceExpenseRecharge, Title: "采购改名", AmountCents: 10000, OccurredAt: day, RemainingBalanceCents: 6000, Note: "补备注"})
			require.NoError(t, err)
			assert.Equal(t, "采购改名", renamed.Title)
			_, err = UpdateFinanceExpense(recharge.ID, FinanceExpense{Kind: FinanceExpenseRecharge, Title: "采购", AmountCents: 9000, OccurredAt: day, RemainingBalanceCents: 6000})
			assert.ErrorIs(t, err, errFinanceExpenseBalanceLocked)

			// 历史支出可补图，随后删除记录会一起删除图片内容。
			// 补传在已有主键上执行，避免新建一笔重复支出。
			filled, err := UpdateFinanceExpense(legacy.ID, FinanceExpense{Kind: FinanceExpenseOther, Title: "域名", AmountCents: 800, OccurredAt: day, PaymentImage: paymentImage, PaymentImageMIME: "image/png"})
			require.NoError(t, err)
			assert.True(t, filled.HasPaymentImage)
			_, err = DeleteFinanceExpense(legacy.ID)
			require.NoError(t, err)
			_, _, err = GetFinanceExpensePaymentImage(legacy.ID)
			assert.ErrorIs(t, err, gorm.ErrRecordNotFound)

			// Root 删除：主记录与它的消耗流水一起删除，不留孤儿流水；重复删除返回未找到。
			deleted, err := DeleteFinanceExpense(recharge.ID)
			require.NoError(t, err)
			assert.Equal(t, "采购改名", deleted.Title)
			var orphans int64
			require.NoError(t, db.Model(&FinanceExpenseConsumption{}).Where("expense_id = ?", recharge.ID).Count(&orphans).Error)
			assert.Zero(t, orphans)
			_, err = DeleteFinanceExpense(recharge.ID)
			assert.ErrorIs(t, err, gorm.ErrRecordNotFound)
		})
	}
}
