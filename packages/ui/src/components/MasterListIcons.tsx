// packages/ui/src/components/MasterListIcons.tsx — 主列表零 emoji 内联矢量图标（停止、折叠箭头、告警与外链箭头）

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

export function LoadMoreIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      className="ov-icon ov-icon-load-more"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M8 3.25V11.75M4.5 8.5L8 12L11.5 8.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function SpinnerIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      className="ov-icon ov-icon-spin"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.7" />
      <path
        d="M13.5 8A5.5 5.5 0 0 0 8 2.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}
