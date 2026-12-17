import type { CardIllustration } from "@shared/card-illustration.ts";

/** Decorative product shapes, with a generic preview for future catalog registrations. */
export function CardArtSvg({ kind }: { kind?: CardIllustration }): React.JSX.Element {
  return (
    <svg className="card-art-svg" viewBox="0 0 440 148" aria-hidden="true" focusable="false">
      <rect className="card-art-panel" x="12" y="8" width="416" height="132" rx="10" />
      <path className="card-art-line" d="M12 34H428" />
      <circle className="card-art-accent" cx="27" cy="21" r="3" />
      <path className="card-art-line" d="M39 21H98" />
      {kind === "setup" ? <>
        {[52, 80, 108].map((y, i) => <g key={y}>
          <rect className="card-art-accent" x="30" y={y} width="16" height="16" rx="4" />
          <path className="card-art-check" d={`M34 ${y + 8}l3 3 5-6`} />
          <path className="card-art-line" d={`M60 ${y + 8}H${[250, 212, 276][i]}`} />
          <rect className="card-art-panel" x="342" y={y} width="64" height="16" rx="8" />
        </g>)}
      </> : kind === "review" ? <>
        <path className="card-art-line" d="M52 90h68V60h194v60H120V90m194 0h72" />
        {[[52, 90], [120, 60], [120, 120], [314, 90], [386, 90]].map(([x, y]) => (
          <g key={`${x}-${y}`} transform={`translate(${x} ${y})`}>
            <circle className="card-art-accent" r="11" />
            <path className="card-art-check" d="M-5 0l4 4 6-8" />
          </g>
        ))}
        {[60, 120].map(y => <g key={y}>
          <rect className="card-art-tile" x="172" y={y - 15} width="88" height="30" rx="6" />
          <path className="card-art-line" d={`M188 ${y}h56`} />
        </g>)}
      </> : kind === "residents" ? <>
        {[30, 98, 166].map((x) => (
          <rect key={x} className="card-art-tile" x={x} y="50" width="56" height="74" rx="6" />
        ))}
        <rect className="card-art-panel" x="248" y="44" width="166" height="86" rx="8" />
        <path className="card-art-line" d="M262 58H340" />
        <circle className="card-art-accent" cx="398" cy="58" r="5" />
        {[72, 101].map((y, i) => <g key={y}>
          <rect className="card-art-tile" x="258" y={y} width="146" height="22" rx="5" />
          <circle className="card-art-accent" cx="271" cy={y + 11} r="4" />
          <path className="card-art-line" d={`M284 ${y + 11}H${[372, 344][i]}`} />
        </g>)}
      </> : kind === "voice" ? <>
        <circle className="card-art-tile" cx="80" cy="88" r="34" />
        <rect className="card-art-accent" x="72" y="68" width="16" height="28" rx="8" />
        <path className="card-art-line" d="M64 88a16 16 0 0 0 32 0M80 104v8" />
        {[56, 82, 108].map((y, i) => <g key={y}>
          <rect className="card-art-tile" x={150 + i * 18} y={y - 8} width={250 - i * 18} height="20" rx="10" />
          <circle className="card-art-accent" cx={164 + i * 18} cy={y + 2} r="4" />
          <path className="card-art-line" d={`M${176 + i * 18} ${y + 2}H${[340, 304, 372][i]}`} />
        </g>)}
      </> : kind === "library" ? <>
        {[30, 158, 286].map((x) => <g key={x}>
          <rect className="card-art-tile" x={x} y="50" width="112" height="72" rx="6" />
          <path className="card-art-accent" d={`M${x + 14} 64h20v24h-20z`} />
          <path className="card-art-line" d={`M${x + 14} 102h76M${x + 46} 72h48M${x + 46} 82h30`} />
        </g>)}
      </> : <>
        {[30, 158, 286].map((x, i) => <g key={x}>
          <path className="card-art-line" d={`M${x} 51h110`} />
          <rect className="card-art-tile" x={x} y="63" width="112" height={48 + i * 6} rx="6" />
          <circle className="card-art-accent" cx={x + 15} cy="79" r="4" />
          <path className="card-art-line" d={`M${x + 28} 79h66M${x + 12} 95h76`} />
        </g>)}
      </>}
    </svg>
  );
}

export function CardArt({ kind = "work" }: { kind?: CardIllustration }) {
  return (
    <div className="card-art" data-kind={kind}>
      <CardArtSvg kind={kind} />
    </div>
  );
}
