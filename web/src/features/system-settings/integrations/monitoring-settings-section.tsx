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
import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect, useMemo, useRef } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import * as z from 'zod'

import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

import {
  SettingsForm,
  SettingsSwitchContent,
  SettingsSwitchItem,
} from '../components/settings-form-layout'
import { SettingsPageFormActions } from '../components/settings-page-context'
import { SettingsSection } from '../components/settings-section'
import { useResetForm } from '../hooks/use-reset-form'
import { useUpdateOption } from '../hooks/use-update-option'
import { safeNumberFieldProps } from '../utils/numeric-field'
import { ModelProbeHistory } from './model-probe-history'

// 与后台的单项 JSON 配置对应，一次保存即可冻结完整的定时计划。
// 这里校验的结构既描述表单输入，也描述选项 JSON 的持久化格式。
// 后台以 Unicode 字符限制题目长度；前端按码点计数，避免把一个表情算成两个字符。
const probeSchema = z
  .object({
    enabled: z.boolean(), // 此开关只控制后台周期，手动操作独立。
    minutes: z.number().int().min(1).max(10080), // 整分钟周期，上限为七天。
    question: z.string().refine((text) => [...text].length <= 8192, {
      message: 'Probe questions are limited to 8192 characters',
    }),
  })
  // 关闭计划时允许完全空白的初始草稿；打开计划必须明确给出问题。
  .refine((p) => p.question.trim().length > 0 || (!p.enabled && !p.question), {
    path: ['question'], // 把跨字段错误定位到问题输入框。
    message: 'Enter a probe question', // 表单组件负责按当前界面语言显示。
  })

const monitoringSchema = z.object({
  perf_metrics_setting: z.object({
    probe: probeSchema, // 跟随指标表单保存，但不拆成多个选项。
    enabled: z.boolean(),
    flush_interval: z.coerce.number().min(1),
    bucket_time: z.enum(['minute', '5min', 'hour']),
    retention_days: z.coerce.number().min(0),
  }),
})

type MonitoringFormInput = z.input<typeof monitoringSchema>
type MonitoringFormValues = z.output<typeof monitoringSchema>

type FlatMonitoringDefaults = {
  'perf_metrics_setting.probe': string // 保持原始序列化形式，以便与已保存选项比较。
  'perf_metrics_setting.enabled': boolean
  'perf_metrics_setting.flush_interval': number
  'perf_metrics_setting.bucket_time': 'minute' | '5min' | 'hour'
  'perf_metrics_setting.retention_days': number
}

type MonitoringSettingsSectionProps = {
  defaultValues: FlatMonitoringDefaults
}

const buildFormDefaults = (
  defaults: MonitoringSettingsSectionProps['defaultValues']
): MonitoringFormInput => ({
  perf_metrics_setting: {
    // 后台返回扁平的字符串选项；表单中的开关、数字与题目需要恢复成各自的类型。
    probe: probeSchema.parse(
      JSON.parse(defaults['perf_metrics_setting.probe']) // 异常配置不能被误显示为正在运行的正常计划。
    ),
    enabled: defaults['perf_metrics_setting.enabled'],
    flush_interval: defaults['perf_metrics_setting.flush_interval'],
    bucket_time: defaults['perf_metrics_setting.bucket_time'],
    retention_days: defaults['perf_metrics_setting.retention_days'],
  },
})

const normalizeDefaults = (
  defaults: MonitoringSettingsSectionProps['defaultValues']
): FlatMonitoringDefaults => ({
  'perf_metrics_setting.probe': defaults['perf_metrics_setting.probe'], // 用于检测计划是否真的发生变化。
  'perf_metrics_setting.enabled': defaults['perf_metrics_setting.enabled'],
  'perf_metrics_setting.flush_interval':
    defaults['perf_metrics_setting.flush_interval'],
  'perf_metrics_setting.bucket_time':
    defaults['perf_metrics_setting.bucket_time'],
  'perf_metrics_setting.retention_days':
    defaults['perf_metrics_setting.retention_days'],
})

const normalizeFormValues = (
  values: MonitoringFormValues
): FlatMonitoringDefaults => ({
  // 本次保存只提交一项 JSON，防止周期先启用而新问题尚未写入。
  'perf_metrics_setting.probe': JSON.stringify(
    values.perf_metrics_setting.probe // JSON 序列化保留题面中的换行与引号。
  ),
  'perf_metrics_setting.enabled': values.perf_metrics_setting.enabled,
  'perf_metrics_setting.flush_interval':
    values.perf_metrics_setting.flush_interval,
  'perf_metrics_setting.bucket_time': values.perf_metrics_setting.bucket_time,
  'perf_metrics_setting.retention_days':
    values.perf_metrics_setting.retention_days,
})

export function MonitoringSettingsSection({
  defaultValues,
}: MonitoringSettingsSectionProps) {
  const { t } = useTranslation()
  const updateOption = useUpdateOption()
  const baselineRef = useRef<FlatMonitoringDefaults>(
    normalizeDefaults(defaultValues)
  )
  const baselineSerializedRef = useRef<string>(
    JSON.stringify(normalizeDefaults(defaultValues))
  )

  const formDefaults = useMemo(
    () => buildFormDefaults(defaultValues),
    [defaultValues]
  )

  const form = useForm<MonitoringFormInput, unknown, MonitoringFormValues>({
    resolver: zodResolver(monitoringSchema),
    defaultValues: formDefaults,
  })

  useResetForm(form, formDefaults)

  useEffect(() => {
    const normalized = normalizeDefaults(defaultValues)
    const serialized = JSON.stringify(normalized)
    if (serialized === baselineSerializedRef.current) return
    baselineRef.current = normalized
    baselineSerializedRef.current = serialized
  }, [defaultValues])

  // 手动操作读取当前编辑的题目，历史批次始终展示运行时的快照。
  // 手动测试不必触发整份设置校验，其请求只包含这一字段。
  // 只订阅题目字段，翻看旧记录时无需订阅整个表单。
  const question = form.watch('perf_metrics_setting.probe.question')
  const perfMetricsEnabled = form.watch('perf_metrics_setting.enabled')

  const onSubmit = async (values: MonitoringFormValues) => {
    const normalized = normalizeFormValues(values)
    const updates = (
      Object.keys(normalized) as Array<keyof FlatMonitoringDefaults>
    ).filter((key) => normalized[key] !== baselineRef.current[key])

    if (updates.length === 0) {
      toast.info(t('No changes to save'))
      return
    }

    for (const key of updates) {
      await updateOption.mutateAsync({
        key,
        value: normalized[key],
      })
    }

    baselineRef.current = normalized
    baselineSerializedRef.current = JSON.stringify(normalized)
  }

  // 父表单负责统一保存；试运行与答卷查询不会改动当前保存基线。
  return (
    <SettingsSection title={t('Model performance metrics')}>
      <Form {...form}>
        <SettingsForm onSubmit={form.handleSubmit(onSubmit)}>
          <SettingsPageFormActions
            onSave={form.handleSubmit(onSubmit)}
            isSaving={updateOption.isPending}
          />
          <p className='text-muted-foreground text-xs'>
            {t(
              'Collect relay latency and success-rate metrics for the model square.'
            )}
          </p>

          <div className='grid grid-cols-1 gap-4 md:grid-cols-4'>
            <FormField
              control={form.control}
              name='perf_metrics_setting.enabled'
              render={({ field }) => (
                <SettingsSwitchItem>
                  <SettingsSwitchContent>
                    <FormLabel>
                      {t('Enable model performance metrics')}
                    </FormLabel>
                  </SettingsSwitchContent>
                  <FormControl>
                    <Switch
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  </FormControl>
                </SettingsSwitchItem>
              )}
            />
            <FormField
              control={form.control}
              name='perf_metrics_setting.flush_interval'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('Flush interval (minutes)')}</FormLabel>
                  <FormControl>
                    <Input
                      type='number'
                      min={1}
                      step={1}
                      {...safeNumberFieldProps(field)}
                      disabled={!perfMetricsEnabled}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='perf_metrics_setting.bucket_time'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('Aggregation bucket')}</FormLabel>
                  <Select
                    items={[
                      { value: 'minute', label: t('1 minute') },
                      { value: '5min', label: t('5 minutes') },
                      { value: 'hour', label: t('1 hour') },
                    ]}
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={!perfMetricsEnabled}
                  >
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent alignItemWithTrigger={false}>
                      <SelectGroup>
                        <SelectItem value='minute'>{t('1 minute')}</SelectItem>
                        <SelectItem value='5min'>{t('5 minutes')}</SelectItem>
                        <SelectItem value='hour'>{t('1 hour')}</SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='perf_metrics_setting.retention_days'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{t('Retention days')}</FormLabel>
                  <FormControl>
                    <Input
                      type='number'
                      min={0}
                      step={1}
                      {...safeNumberFieldProps(field)}
                      disabled={!perfMetricsEnabled}
                    />
                  </FormControl>
                  <FormDescription>
                    {t('0 means data is kept permanently')}
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
          {/* 调度依赖指标采集开关；关闭采集会暂停后续自动轮次。 */}
          <FormField
            control={form.control}
            name='perf_metrics_setting.probe.enabled' // 保存在计划内，不改动现有指标总开关。
            render={({ field }) => (
              <SettingsSwitchItem>
                <SettingsSwitchContent>
                  <FormLabel>{t('Scheduled model probes')}</FormLabel>
                  <FormDescription>
                    {t(
                      'Each run sends the question once per text model and uses upstream quota.'
                    )}
                  </FormDescription>
                </SettingsSwitchContent>
                <FormControl>
                  <Switch
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    disabled={!perfMetricsEnabled} // 总指标停用期间保留计划，恢复后按原周期运行。
                  />
                </FormControl>
              </SettingsSwitchItem>
            )}
          />
          {/* 间隔与指标刷盘周期独立，修改其中一个不应触动另一个。 */}
          <FormField
            control={form.control}
            name='perf_metrics_setting.probe.minutes' // 以分钟存储，提交时不换算为秒。
            render={({ field }) => (
              <FormItem>
                <FormLabel>{t('Probe interval (minutes)')}</FormLabel>
                <FormControl>
                  <Input
                    type='number'
                    min={1}
                    max={10080} // 上限七天，与后端计划校验一致。
                    {...safeNumberFieldProps(field)} // 防止临时清空数字输入时提交 NaN。
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          {/* 单一多行字段保留完整挑战，避免按换行意外拆分成多次付费请求。 */}
          <FormField
            control={form.control}
            name='perf_metrics_setting.probe.question' // 一份草稿同时供立即测试和计划保存使用。
            render={({ field }) => (
              <FormItem>
                <FormLabel>{t('Probe question')}</FormLabel>
                <FormControl>
                  {/* 不设 HTML maxLength，它按 UTF-16 单元截断，与服务端码点上限不同。 */}
                  <Textarea {...field} />
                </FormControl>
                <FormDescription>
                  {t(
                    'For ModelTrace, paste its challenge here and copy the saved answer back to the same challenge.'
                  )}
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        </SettingsForm>
      </Form>
      {/* 历史操作放在设置表单以外，复制、导出和翻页都不会触发保存。 */}
      <ModelProbeHistory question={question} />
    </SettingsSection>
  )
}
