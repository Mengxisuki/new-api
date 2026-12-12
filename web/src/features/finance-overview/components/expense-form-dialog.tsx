/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
// 支出登记弹窗。
//
// 填写顺序（与界面从上到下一致）：
// 1. 这是哪种支出？——订阅 / 充值采购 / 代充值 / 其他，四张带一句话说明的卡片。
// 2. 基本信息——这笔钱花在什么上、付了多少钱、哪天付的；充值采购另问“现在还剩多少”。
// 3. 只有订阅才出现服务期——从哪天开始、到哪天结束（含当天），并即时提示“共几天、每天约多少钱”。
// 4. 付款图片（新建必填）与备注（可不填）。
//
// 旧版问题与对应改动：
// - 旧版三个日期框只有浏览器自带的“年/月/日”占位，看不出哪个是付款日、哪个是服务期；
//   现在每个框都有看得见的标题和说明，并通过 aria-describedby 让读屏一并读出。
// - 旧版用下拉框选类型，选之前不知道各类型的区别；现在用卡片直接写出每类怎么算钱。
// - 旧版提交失败没有字段级提示；现在按字段显示错误，保存失败时保留草稿。
//
// 数据边界：表单只保存“元”和“YYYY-MM-DD”字符串，换算统一在 lib/expense-form.ts 完成；
// 本组件不直接拼接口载荷，避免换算规则在多处分叉。
// 表单遵循项目约定：React Hook Form 管理草稿，Zod schema 负责提交前校验。
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQueryClient } from '@tanstack/react-query' // 保存走 mutation，成功后让台账查询失效重取。
import { useMemo } from 'react' // 缓存 schema，只有语言切换时才重建。
import { Controller, useForm, useWatch } from 'react-hook-form' // useWatch 只订阅界面需要的几个字段，减少整表重渲染。
import { useTranslation } from 'react-i18next' // 组件内取 t，语言切换会触发重新渲染。
import { toast } from 'sonner' // 成功提示与站点其他保存操作保持一致。

// 共享弹窗提供标题、焦点约束、窄屏滚动和页脚布局，不在这里重新拼装弹层。
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
// Field 系列负责“标题—输入—说明—错误”的排版与无效态配色。
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from '@/components/ui/field'
import { IconBadge } from '@/components/ui/icon-badge' // 类型卡片上的图标底色。
import { Input } from '@/components/ui/input' // 文本、金额与日期都用同一个基础输入框。
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group' // 类型三选一，键盘可用方向键切换。
import { toIntlLocale } from '@/i18n/languages' // 界面语言码转合法 Intl 标签。
// 服务端失败统一走公共错误处理，保留后端给出的具体原因。
import { handleServerError } from '@/lib/handle-server-error'

import {
  createFinanceExpense,
  updateFinanceExpense,
  type FinanceExpense,
} from '../api' // 接口在边界用 zod 解析响应。
import { EXPENSE_KINDS, formatCNY } from '../constants' // 类型卡片与台账分栏共用同一份元数据。
import {
  coverageDays,
  createExpenseFormSchema,
  emptyExpenseForm,
  expenseToForm,
  isYuanAmount,
  PAYMENT_IMAGE_TYPES,
  toExpensePayload,
  yuanToCents,
  type ExpenseFormValues,
} from '../lib/expense-form' // 校验与换算的唯一实现。

// 页脚按钮在 form 外部，通过 form 属性关联提交，保持共享弹窗的页脚布局。
const FORM_ID = 'finance-expense-form'

// 表单里会出现的文本输入字段名；类型卡片单独用单选组渲染。
type TextFieldName =
  | 'title' // 这笔钱花在什么上
  | 'amount' // 付款金额（元）
  | 'occurred' // 付款日期
  | 'coverageStart' // 订阅服务开始日
  | 'coverageEnd' // 订阅服务结束日（含当天）
  | 'remaining' // 充值采购的当前剩余余额
  | 'receivable' // 代充值：客户该付的钱
  | 'rechargeAccount' // 代充值：被充值的账号
  | 'handler' // 代充值：办理人
  | 'note' // 备注

// 原生日期框的上限：四位年份，与服务端日期合法范围一致。
const DATE_INPUT = { type: 'date', max: '9999-12-31' } as const
// 金额框在手机上弹出带小数点的数字键盘，占位符示范“元.角分”的写法。
const MONEY_INPUT = { inputMode: 'decimal', placeholder: '0.00' } as const

// 登记支出弹窗：先选“这是哪种支出”，再按类型只显示需要填的字段。
// 每个输入都有看得见的标题和一句说明，日期框不再只靠浏览器的空白占位让人猜含义。
// 提交成功后只刷新支出台账；失败时保留草稿，并在弹窗内给出持续可见的错误提示。
// 不复用 PoolSubscriptionDialog：那个表单只有名称和两个日期，且写入号池周期接口，
// 这里需要类型选择、金额与余额字段，二者只共享底层的日期换算函数。
export function ExpenseFormDialog(props: {
  open: boolean // 由台账面板控制开关，便于从“登记一笔支出”按钮打开。
  // 打开时预选的类型，通常是用户当前正在查看的分栏，减少一次选择。
  defaultKind: FinanceExpense['kind']
  // 传入已有记录即进入 Root 编辑模式：表单回显原值，保存时调用修改接口。
  expense?: FinanceExpense
  onOpenChange: (open: boolean) => void
}) {
  const editing = props.expense
  const { t, i18n } = useTranslation()
  // “每天约多少钱”的提示同样是金额，需要按当前界面语言格式化。
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const client = useQueryClient() // 用于保存后刷新台账。
  // 校验文案依赖当前语言，随语言切换重新创建。
  // 新建所有类型都校验图片；编辑可保留原图，也可给历史支出补传。
  const requirePaymentImage = !editing // 是否必填只由新建或编辑决定。
  const schema = useMemo(
    () => createExpenseFormSchema(t, requirePaymentImage),
    [t, requirePaymentImage] // 切换分类不重建校验规则。
  )
  const form = useForm<ExpenseFormValues>({
    resolver: zodResolver(schema), // 提交时用 schema 校验并把错误挂到对应字段。
    // 编辑时回显原记录；新建时是只预选类型的空草稿。
    defaultValues: editing
      ? expenseToForm(editing)
      : emptyExpenseForm(props.defaultKind),
  })
  const errors = form.formState.errors // 每个字段的错误按名称读取。
  // 只订阅会影响界面的字段：类型决定显示哪些框，金额和服务期用于即时换算提示。
  const [kind, amount, coverageStart, coverageEnd] = useWatch({
    control: form.control,
    name: ['kind', 'amount', 'coverageStart', 'coverageEnd'],
  })
  const save = useMutation({
    mutationFn: (values: ExpenseFormValues) => {
      // 金额和日期沿用现有换算，图片随同一次保存，而不是先生成独立附件。
      const input = toExpensePayload(values)
      // 编辑保留空值语义，实际图片由服务端按编号关联。
      if (editing) {
        return updateFinanceExpense(editing.id, input, values.paymentImage)
      }
      // 共用表单的文件类型允许空值，进入创建接口前收窄为 File。
      if (!values.paymentImage) {
        throw new Error(t('Please upload a payment image'))
      }
      return createFinanceExpense(input, values.paymentImage)
    },
    onSuccess: async () => {
      // 先刷新台账再提示成功，避免提示出现时列表仍是旧数据。
      await client.invalidateQueries({ queryKey: ['finance-expenses'] })
      toast.success(t('Saved successfully'))
      // 新建后清空草稿但保留刚才的类型，连续登记同类支出时不用重复选择；编辑弹窗关闭即卸载。
      if (!editing) form.reset(emptyExpenseForm(form.getValues('kind')))
      props.onOpenChange(false)
    },
    onError: (error) => handleServerError(error, t('Failed to save expense')),
  })

  // 已登记过余额消耗的充值采购：类型、金额和剩余余额只读，与服务端锁定规则一致。
  const locked = Boolean(editing?.balance_locked)
  // 只读框加浅灰底色，和可编辑的框一眼区分开。
  const lockedInput = locked
    ? { readOnly: true, 'aria-readonly': true, className: 'bg-muted/50' }
    : {}
  // 代充值把“名称/金额”问成“套餐名/实付”，并额外询问应收、账号和办理人。
  const isAccountRecharge = kind === 'account_recharge'
  // 订阅填好服务期后即时换算“共几天、每天约多少钱”，让用户确认日期没有填反或填错月份。
  const days =
    kind === 'subscription' ? coverageDays(coverageStart, coverageEnd) : 0
  const amountCents = isYuanAmount(amount) ? yuanToCents(amount) : 0 // 金额格式不对时按 0 处理，只影响提示，不影响校验。
  // 信息不完整时退回到静态说明，提示框始终有内容，布局不会跳动。
  const perDayHint =
    days > 0 && amountCents > 0
      ? t('{{days}} days in total, about {{amount}} per day', {
          days,
          amount: formatCNY(Math.round(amountCents / days), locale),
        })
      : t('The last day the service can be used. That day is included.')

  // 同一组“标题 + 输入 + 说明 + 错误”的结构在多个字段间复用，保持每个输入的阅读顺序一致。
  // 说明文字通过 aria-describedby 关联到输入框，读屏聚焦输入时会一并读出。
  const textField = (
    name: TextFieldName,
    label: string,
    description: string,
    inputProps: React.ComponentProps<typeof Input> // 类型、输入模式、占位符等由调用方决定。
  ) => (
    <Field data-invalid={Boolean(errors[name])}>
      <FieldLabel htmlFor={`expense-${name}`}>{label}</FieldLabel>
      <Input
        id={`expense-${name}`} // 与标题的 htmlFor 对应，点击标题即可聚焦。
        disabled={save.isPending} // 保存中锁定输入，确保提交的就是界面上看到的内容。
        aria-invalid={Boolean(errors[name])} // 与红色描边同步，读屏也能知道该框有误。
        aria-describedby={`expense-${name}-hint`}
        {...inputProps} // 放在 register 之前，确保 name/onChange 不被意外覆盖。
        {...form.register(name)} // 非受控输入，键入时不触发整表重渲染。
      />
      <FieldDescription id={`expense-${name}-hint`}>
        {description}
      </FieldDescription>
      {/* 错误紧跟在说明下方，指出这一个框哪里不对。 */}
      <FieldError errors={[errors[name]]} />
    </Field>
  )

  // 取消、Esc 和点击遮罩都经过这里。保存中禁止关闭，失败重试仍保留已选图片。
  // 重新打开时浏览器不能回填文件框，须同步丢弃表单缓存中的旧图，防止误传。
  const handleOpenChange = (open: boolean) => {
    if (save.isPending) return
    if (!open) form.resetField('paymentImage')
    props.onOpenChange(open)
  }

  return (
    <Dialog
      open={props.open} // 开关由台账面板控制。
      onOpenChange={handleOpenChange}
      title={editing ? t('Edit expense') : t('Record an expense')} // 与触发按钮同名，读者知道自己点开了什么。
      description={t(
        'Answer the questions below. Dates follow Beijing time and amounts are in CNY.'
      )}
      footer={
        <>
          <Button
            variant='outline' // 取消是次要操作，视觉上弱于保存。
            disabled={save.isPending}
            onClick={() => handleOpenChange(false)} // 取消只关闭弹窗，不发任何请求。
          >
            {t('Cancel')}
          </Button>
          {/* 回车与点击保存走同一个 submit 流程，校验失败时焦点会跳到第一个出错的框。 */}
          <Button type='submit' form={FORM_ID} disabled={save.isPending}>
            {editing ? t('Save changes') : t('Save expense')}
          </Button>
        </>
      }
    >
      <form
        id={FORM_ID} // 页脚保存按钮通过同一 id 关联本表单。
        onSubmit={form.handleSubmit((values) => save.mutate(values))}
      >
        <FieldGroup>
          {/* 第一步：类型决定后面要填哪些字段，用带说明的大卡片代替下拉框。 */}
          <FieldSet>
            <FieldLegend variant='label'>
              {t('What kind of expense is this?')}
            </FieldLegend>
            <RadioGroup
              value={kind} // 当前选中的类型，来自表单状态。
              onValueChange={(value) =>
                // 首次提交前切换类型不立即报错；提交过一次后切换会重新校验，错误随类型更新。
                form.setValue('kind', value as FinanceExpense['kind'], {
                  shouldValidate: form.formState.isSubmitted,
                })
              }
              className='grid gap-2 sm:grid-cols-2' // 宽屏两两并排，四张卡片排成两行；手机上竖排。
            >
              {EXPENSE_KINDS.map((option) => {
                const Icon = option.icon
                return (
                  // 整张卡片都是标签，点卡片任意位置即可选中，不必瞄准小圆点。
                  <FieldLabel
                    key={option.value} // 类型值唯一，可直接作为列表键。
                    htmlFor={`expense-kind-${option.value}`} // 整张卡片关联到对应单选项。
                  >
                    <Field orientation='horizontal'>
                      <FieldContent>
                        <FieldTitle>
                          {/* 图标与台账分栏使用同一套色调，选中后在列表里能对上。 */}
                          <IconBadge tone={option.tone} size='xs'>
                            <Icon />
                          </IconBadge>
                          {t(option.labelKey)}
                        </FieldTitle>
                        <FieldDescription className='text-xs'>
                          {t(option.descriptionKey)}
                        </FieldDescription>
                      </FieldContent>
                      <RadioGroupItem
                        id={`expense-kind-${option.value}`} // 供卡片标签关联。
                        value={option.value} // 与后端枚举值一致。
                        disabled={save.isPending || locked}
                      />
                    </Field>
                  </FieldLabel>
                )
              })}
            </RadioGroup>
          </FieldSet>

          {/* 锁定说明紧贴在只读字段上方，告诉 Root 为什么改不了、该怎么办。 */}
          {locked && (
            <p
              role='note'
              className='bg-muted/60 text-foreground/80 rounded-lg px-3 py-2 text-sm'
            >
              {t(
                'This top-up already has balance updates, so its type, amount and remaining balance cannot be changed. Delete it and record it again if they are wrong.'
              )}
            </p>
          )}
          {/* 第二步：所有类型都要填的基本信息；代充值把名称和金额问成“套餐名”和“实付”。 */}
          <div className='grid gap-4 sm:grid-cols-2'>
            {isAccountRecharge
              ? textField(
                  'title',
                  t('Package name'), // 代充值：名称就是给客户买的套餐。
                  t(
                    'The plan bought for the customer, such as ChatGPT Plus monthly.'
                  ),
                  { maxLength: 160 }
                )
              : textField(
                  'title',
                  t('What did we pay for?'), // 非代充值的通用问法。
                  t(
                    'A short name you will recognise later, such as Cloud server for November.'
                  ),
                  { maxLength: 160 } // 浏览器即时限制长度，正式校验仍由 schema 完成。
                )}
            {isAccountRecharge
              ? textField(
                  'amount',
                  t('Actually paid (CNY)'), // 代充值：金额就是实付。
                  t('What we really paid for this top-up, e.g. 120.00.'),
                  { ...MONEY_INPUT, ...lockedInput }
                )
              : textField(
                  'amount',
                  t('How much did we pay? (CNY)'), // 非代充值的金额问法。
                  t('The full amount that left our account, e.g. 299.00.'),
                  { ...MONEY_INPUT, ...lockedInput }
                )}
            {textField(
              'occurred',
              t('Payment date'),
              t('The day the money was paid out.'),
              DATE_INPUT
            )}
            {kind === 'recharge' &&
              textField(
                'remaining',
                t('How much is left right now? (CNY)'),
                t(
                  'The unused balance in the supplier account. Leave empty if nothing has been used yet.'
                ),
                { ...MONEY_INPUT, ...lockedInput }
              )}
          </div>

          {/* 第三步（代充值）：客户该付多少、给谁充、谁办的；应收只用来和实付对比，不算进收入。 */}
          {isAccountRecharge && (
            <div className='bg-muted/40 grid gap-4 rounded-xl border p-4 sm:grid-cols-2'>
              {textField(
                'receivable', // 客户应付金额（元）。
                t('Due from customer (CNY)'), // 标题写明“应收”，与实付区分。
                t(
                  'What the customer should pay us for this order. Only used to compare with what we paid.'
                ),
                MONEY_INPUT
              )}
              {textField(
                'rechargeAccount', // 被充值的账号。
                t('Recharged account'), // 例如客户邮箱。
                t(
                  'The account that received the top-up, such as the customer email.'
                ),
                { maxLength: 254, autoComplete: 'off' } // 客户账号不让浏览器记住或自动填充。
              )}
              {textField(
                'handler', // 办理人。
                t('Handled by'), // 业务员或渠道。
                t('Who did the top-up, such as a sales staff name or channel.'),
                { maxLength: 64 } // 与后端 64 字上限一致。
              )}
            </div>
          )}

          {/* 第三步（订阅）：只有订阅需要服务期，系统按这段天数把费用平均分到每一天。 */}
          {kind === 'subscription' && (
            // 浅色底框把两个服务期日期圈在一起，与上面的“付款日期”明确区分。
            <div className='bg-muted/40 grid gap-4 rounded-xl border p-4 sm:grid-cols-2'>
              {textField(
                'coverageStart',
                t('Service starts on'),
                t('The first day the service can be used.'),
                DATE_INPUT
              )}
              {/* 结束日的说明会变成“共几天、每天约多少钱”，填完即可自查。 */}
              {textField(
                'coverageEnd',
                t('Service ends on'),
                perDayHint,
                DATE_INPUT
              )}
            </div>
          )}

          {/* 放在类型专属字段之后，切换分类时同一个文件输入会保留选图。 */}
          <Controller
            control={form.control}
            name='paymentImage' // 与普通文本框分开绑定，保留原生文件对象。
            render={({ field, fieldState }) => (
              <Field
                data-invalid={fieldState.invalid} // 标签和输入框同步显示错误。
                data-disabled={save.isPending} // 提交中锁定附件，避免显示与请求内容不一致。
              >
                <FieldLabel htmlFor='expense-payment-image'>
                  {requirePaymentImage
                    ? t('Payment image (required)')
                    : t('Payment image')}
                </FieldLabel>
                <Input
                  id='expense-payment-image'
                  type='file' // 原生选择器显示本次选中的文件名。
                  accept={PAYMENT_IMAGE_TYPES.join(',')} // 这里只过滤候选，服务端独立解码。
                  disabled={save.isPending}
                  aria-required={requirePaymentImage} // 交给表单提供本地化必填提示。
                  aria-invalid={fieldState.invalid}
                  // 读屏只关联当前渲染的说明或错误。
                  aria-describedby={
                    fieldState.invalid
                      ? 'expense-payment-image-error'
                      : 'expense-payment-image-hint'
                  }
                  name={field.name}
                  ref={field.ref} // 校验失败时可将焦点移到文件框。
                  onBlur={field.onBlur} // 纳入统一的字段触碰状态管理。
                  // 文件框由浏览器管理，表单只接收单张文件，不回写 value。
                  onChange={
                    (event) =>
                      field.onChange(event.currentTarget.files?.[0] ?? null) // 清空选择时还原空草稿值。
                  }
                />
                {/* 格式错误和上传说明共用文案，错误时只显示一次。 */}
                {fieldState.invalid ? (
                  <FieldError
                    id='expense-payment-image-error'
                    errors={[fieldState.error]} // 仅展示本字段的错误，不覆盖日期等提示。
                  />
                ) : (
                  <FieldDescription id='expense-payment-image-hint'>
                    {t('Choose a valid PNG, JPEG or WebP image up to 5 MiB')}
                  </FieldDescription>
                )}
              </Field>
            )}
          />

          {textField(
            'note',
            t('Note (optional)'),
            t(
              'Anything that helps with checking later, such as an invoice number.'
            ),
            {}
          )}

          {/* 除瞬时提示外再保留一条持续可见的失败说明，草稿不会被清空。 */}
          {save.isError && (
            <p role='alert' className='text-destructive text-sm'>
              {t('Save failed. Your changes are kept; please retry.')}
            </p>
          )}
        </FieldGroup>
      </form>
    </Dialog>
  )
}
