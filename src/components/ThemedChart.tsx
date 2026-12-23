import ReactEChartsCore from 'echarts-for-react/lib/core'
import type { EChartsOption } from 'echarts'
import { useMemo, type ComponentProps } from 'react'
import { chartOptionForTheme } from '../lib/chartTheme'
import { echarts } from '../lib/echarts'
import { useTheme } from '../lib/theme'

type Props = Omit<ComponentProps<typeof ReactEChartsCore>, 'option' | 'echarts'> & {
  option: EChartsOption
}

/** 跟随昼夜主题自动调整配色的 ECharts 包装组件（使用按需注册的 echarts 实例）。 */
export function ThemedChart({ option, ...rest }: Props) {
  const { theme } = useTheme()
  const themedOption = useMemo(() => chartOptionForTheme(option, theme), [option, theme])
  return <ReactEChartsCore echarts={echarts} option={themedOption} {...rest} />
}
