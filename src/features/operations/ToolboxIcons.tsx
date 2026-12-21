interface ToolboxIconProps {
  size?: number
  className?: string
  strokeWidth?: number
}

export function ToolboxFolderIcon({ size = 16, className, strokeWidth = 1.8 }: ToolboxIconProps) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width={size} height={size}
      className={className} fill="none" stroke="currentColor" strokeWidth={strokeWidth}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M8.5 7V5.8A1.8 1.8 0 0 1 10.3 4h3.4a1.8 1.8 0 0 1 1.8 1.8V7" />
      <rect x="3.2" y="7" width="17.6" height="13" rx="3.2" fill="currentColor" fillOpacity=".12" />
      <path d="M3.3 12.1c2 .9 4.4 1.4 7.2 1.6m3 0c2.8-.2 5.2-.7 7.2-1.6" />
      <rect x="10.5" y="12.2" width="3" height="3" rx=".75" />
    </svg>
  )
}

export function ToolboxToolIcon({ size = 16, className, strokeWidth = 1.8 }: ToolboxIconProps) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width={size} height={size}
      className={className} fill="none" stroke="currentColor" strokeWidth={strokeWidth}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path fill="currentColor" fillOpacity=".12"
        d="M13 5.1a5.4 5.4 0 0 1 4.8-1.3l-3 3 2.4 2.4 3-3a5.4 5.4 0 0 1-7 6.4l-6.9 7a2 2 0 0 1-2.9-2.8l7-7a5.4 5.4 0 0 1 2.6-4.7Z" />
      <circle cx="5.1" cy="18.1" r=".85" fill="currentColor" stroke="none" />
    </svg>
  )
}
