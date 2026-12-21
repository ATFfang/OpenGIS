import { useEffect, useState } from 'react'
import eyesClosedImg from '@/assets/opengis-eyes-closed.png'
import crashImg from '@/assets/opengis-eyes-crash.png'
import smileImg from '@/assets/opengis-eyes-smile.png'
import surprisedImg from '@/assets/opengis-eyes-surprised.png'
import appIconImg from '../../../../resources/icons/app-icon.png'

const MIN_BLINK_INTERVAL_MS = 1500
const MAX_BLINK_INTERVAL_MS = 3000
const BLINK_DURATION_MS = 140
const DOUBLE_BLINK_GAP_MS = 110
const DOUBLE_BLINK_CHANCE = 0.2
const EXPRESSIONS = [
  { src: smileImg, durationMs: 850 },
  { src: surprisedImg, durationMs: 650 },
  { src: crashImg, durationMs: 950 },
]
const EYE_FRAMES = [eyesClosedImg, ...EXPRESSIONS.map(({ src }) => src)]

/**
 * Logo with subtle Siri-like animated glow behind it.
 * Soft blurred color blobs — no hard edges, no visible circles.
 */
export default function OrbLogo({ size = 80 }: { size?: number }) {
  const [eyeFrame, setEyeFrame] = useState<string | null>(null)
  const glowSize = Math.round(size * 1.7)
  const glowOffset = Math.round((glowSize - size) / 2)
  const blur = Math.round(size * 0.28)

  useEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let timeout: number | undefined
    let nextExpressionIndex = 0
    let blinksBeforeExpression = 2

    function scheduleIdleAnimation() {
      const delay = MIN_BLINK_INTERVAL_MS + Math.random() * (MAX_BLINK_INTERVAL_MS - MIN_BLINK_INTERVAL_MS)
      timeout = window.setTimeout(() => {
        if (blinksBeforeExpression > 0) {
          blinksBeforeExpression -= 1
          blink(Math.random() < DOUBLE_BLINK_CHANCE)
          return
        }

        const expression = EXPRESSIONS[nextExpressionIndex]
        nextExpressionIndex = (nextExpressionIndex + 1) % EXPRESSIONS.length
        blinksBeforeExpression = 2 + Math.floor(Math.random() * 3)
        showFrame(expression.src, expression.durationMs, scheduleIdleAnimation)
      }, delay)
    }

    function showFrame(src: string, durationMs: number, onComplete: () => void) {
      setEyeFrame(src)
      timeout = window.setTimeout(() => {
        setEyeFrame(null)
        onComplete()
      }, durationMs)
    }

    function blink(doubleBlink: boolean) {
      showFrame(eyesClosedImg, BLINK_DURATION_MS, () => {
        if (doubleBlink) {
          timeout = window.setTimeout(() => blink(false), DOUBLE_BLINK_GAP_MS)
        } else {
          scheduleIdleAnimation()
        }
      })
    }

    function syncMotionPreference() {
      window.clearTimeout(timeout)
      setEyeFrame(null)
      if (!reducedMotion.matches) scheduleIdleAnimation()
    }

    syncMotionPreference()
    reducedMotion.addEventListener('change', syncMotionPreference)
    return () => {
      window.clearTimeout(timeout)
      reducedMotion.removeEventListener('change', syncMotionPreference)
    }
  }, [])

  return (
    <div
      className="relative flex items-center justify-center"
      style={{ width: size, height: size }}
    >
      {/* Soft glow layer — heavily blurred so no visible circle edges */}
      <div
        className="absolute"
        style={{
          width: glowSize,
          height: glowSize,
          top: -glowOffset,
          left: -glowOffset,
          filter: `blur(${blur}px)`,
          opacity: 0.8,
          animation: 'orb-rotate 7s ease-in-out infinite',
        }}
      >
        {/* Blob 1 */}
        <div
          className="absolute"
          style={{
            width: '80%', height: '80%', top: '5%', left: '10%',
            borderRadius: '50%',
            background: 'radial-gradient(circle, var(--orb-color-1), transparent 60%)',
            animation: 'orb-drift-1 4s ease-in-out infinite',
          }}
        />
        {/* Blob 2 */}
        <div
          className="absolute"
          style={{
            width: '70%', height: '70%', top: '15%', left: '20%',
            borderRadius: '50%',
            background: 'radial-gradient(circle, var(--orb-color-2), transparent 60%)',
            animation: 'orb-drift-2 5s ease-in-out infinite',
          }}
        />
        {/* Blob 3 */}
        <div
          className="absolute"
          style={{
            width: '65%', height: '65%', top: '18%', left: '2%',
            borderRadius: '50%',
            background: 'radial-gradient(circle, var(--orb-color-3), transparent 60%)',
            animation: 'orb-drift-3 4.5s ease-in-out infinite',
          }}
        />
        {/* Blob 4 */}
        <div
          className="absolute"
          style={{
            width: '55%', height: '55%', top: '8%', left: '25%',
            borderRadius: '50%',
            background: 'radial-gradient(circle, var(--orb-color-4), transparent 60%)',
            animation: 'orb-drift-4 5.5s ease-in-out infinite',
          }}
        />
        {/* Blob 5 */}
        <div
          className="absolute"
          style={{
            width: '50%', height: '50%', top: '25%', left: '28%',
            borderRadius: '50%',
            background: 'radial-gradient(circle, var(--orb-color-5), transparent 55%)',
            animation: 'orb-drift-5 3.5s ease-in-out infinite',
          }}
        />
      </div>

      {/* Logo */}
      <img
        src={appIconImg}
        alt="OpenGIS"
        className="relative z-[2] rounded-2xl"
        style={{ width: size, height: size, objectFit: 'contain' }}
      />
      {/* Keep the globe and silhouette fixed by swapping only the eyes. */}
      {EYE_FRAMES.map((src) => (
        <img
          key={src}
          src={src}
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[2] h-full w-full object-contain"
          style={{ clipPath: 'inset(29% 25% 58% 48% round 3%)', opacity: eyeFrame === src ? 1 : 0 }}
        />
      ))}
    </div>
  )
}
