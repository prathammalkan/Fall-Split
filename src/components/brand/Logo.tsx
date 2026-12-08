interface LogoProps {
  size?: number;
  className?: string;
  showText?: boolean;
}

export function Logo({ size = 32, className = '', showText = false }: LogoProps) {
  return (
    <div className={`inline-flex items-center gap-2.5 ${className}`}>
      <div
        className="flex shrink-0 items-center justify-center rounded-[28%] bg-gradient-to-br from-orange-500 to-orange-600 shadow-sm ring-1 ring-white/20 ring-inset"
        style={{ width: size, height: size }}
      >
        <svg
          width={Math.round(size * 0.58)}
          height={Math.round(size * 0.58)}
          viewBox="0 0 32 32"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-label="Fall Split logo"
          role="img"
        >
          <path d="M18 2L5 17.5H15L14 30L27 14.5H17L18 2Z" fill="white" stroke="none" />
          <path
            d="M21 7.5L26 12.5"
            stroke="white"
            strokeWidth="2.4"
            strokeLinecap="round"
            opacity="0.48"
          />
        </svg>
      </div>
      {showText && (
        <span className="logo-text text-[19px] leading-none tracking-[-0.025em]">
          Fall<span className="logo-accent"> Split</span>
        </span>
      )}
    </div>
  );
}

export function LogoFull({ className = '' }: { className?: string }) {
  return <Logo size={28} className={className} showText />;
}
