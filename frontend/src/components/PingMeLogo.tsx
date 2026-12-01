interface PingMeLogoProps {
  size?: number
}

export default function PingMeLogo({ size = 28 }: PingMeLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      style={{ flexShrink: 0, display: 'block' }}
    >
      <rect width="512" height="512" rx="112" fill="var(--color-text)" />
      <circle cx="256" cy="256" r="168" stroke="var(--color-bg)" strokeWidth="20" strokeOpacity="0.24" />
      <circle cx="256" cy="256" r="114" stroke="var(--color-bg)" strokeWidth="24" strokeOpacity="0.58" />
      <circle cx="256" cy="256" r="54" fill="var(--color-bg)" />
      <circle cx="358" cy="154" r="24" fill="var(--color-bg)" />
    </svg>
  )
}
