import type { ChangeEventHandler, CSSProperties } from 'react'

interface LayerStyleSliderProps {
  min: number
  max: number
  step: number
  value: number
  onChange: ChangeEventHandler<HTMLInputElement>
  disabled?: boolean
  className?: string
}

export function LayerStyleSlider({ min, max, step, value, onChange, disabled, className = '' }: LayerStyleSliderProps) {
  const percentage = max > min ? Math.max(0, Math.min(100, (value - min) / (max - min) * 100)) : 0
  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={onChange}
      disabled={disabled}
      className={`og-range min-w-0 ${className}`}
      style={{ '--og-range-pct': `${percentage}%` } as CSSProperties}
    />
  )
}
