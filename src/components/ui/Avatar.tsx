interface AvatarProps {
  src?: string | null;
  name: string;
  size?: number;
  className?: string;
}

function getInitials(name: string): string {
  return name
    .split(' ')
    .map((n) => n[0] ?? '')
    .join('')
    .toUpperCase()
    .slice(0, 2);
}

function getAvatarGradient(name: string): string {
  const palettes = [
    'linear-gradient(135deg, #c2410c, #f97316)',
    'linear-gradient(135deg, #15803d, #22c55e)',
    'linear-gradient(135deg, #1d4ed8, #3b82f6)',
    'linear-gradient(135deg, #6d28d9, #8b5cf6)',
    'linear-gradient(135deg, #be185d, #ec4899)',
    'linear-gradient(135deg, #0e7490, #06b6d4)',
    'linear-gradient(135deg, #b45309, #f59e0b)',
    'linear-gradient(135deg, #b91c1c, #ef4444)',
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return palettes[Math.abs(hash) % palettes.length] ?? palettes[0]!;
}

export function Avatar({ src, name, size = 36, className = '' }: AvatarProps) {
  const initials = getInitials(name);
  const background = getAvatarGradient(name);

  if (src) {
    return (
      <img
        src={src}
        alt={name}
        width={size}
        height={size}
        className={`avatar flex-shrink-0 ring-1 ring-black/10 ring-inset dark:ring-white/15 ${className}`}
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <div
      className={`avatar flex flex-shrink-0 items-center justify-center font-semibold tracking-tight text-white shadow-xs ring-1 ring-white/15 ring-inset ${className}`}
      style={{ width: size, height: size, background, fontSize: size * 0.37 }}
      aria-label={name}
      role="img"
    >
      {initials}
    </div>
  );
}
