// packages/ui/src/components/MasterListIcons.tsx — 主列表零 emoji 内联矢量图标（停止、折叠箭头、盲审锁、告警与外链箭头）

export function StopIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      className="ov-icon ov-icon-stop"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.75" fill="currentColor" />
    </svg>
  );
}

export function ChevronIcon({
  expanded,
  size = 12,
}: {
  readonly expanded: boolean;
  readonly size?: number;
}) {
  return (
    <svg
      className={`ov-icon ov-chevron${expanded ? ' is-expanded' : ''}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M6 3.5L10.5 8L6 12.5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function LockIcon({ size = 11 }: { readonly size?: number }) {
  return (
    <svg
      className="ov-icon ov-icon-lock"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="3.25"
        y="7.25"
        width="9.5"
        height="6.5"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function AlertIcon({ size = 11 }: { readonly size?: number }) {
  return (
    <svg
      className="ov-icon ov-icon-alert"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M8 2.25L14.25 13.25H1.75L8 2.25Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M8 6.25V9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="11.5" r="0.85" fill="currentColor" />
    </svg>
  );
}

export function ArrowUpRightIcon({ size = 11 }: { readonly size?: number }) {
  return (
    <svg
      className="ov-icon ov-icon-link"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M5.25 10.75L10.75 5.25M6.25 5.25H10.75V9.75"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
