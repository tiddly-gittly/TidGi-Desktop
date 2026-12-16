import { Box } from '@mui/material';
import { keyframes } from '@mui/material/styles';
import React, { memo, useId } from 'react';

const ripple = keyframes`to { stroke-dashoffset: -54; }`;
const packetWidth = 84;
const advance = keyframes`from { transform: translateX(-${packetWidth}px); } to { transform: translateX(0); }`;

function Inlet({ gradient }: { gradient: string }) {
  return (
    <svg width='100%' height='44' viewBox='0 0 132 44' preserveAspectRatio='none' fill='none' stroke={`url(#${gradient})`} strokeLinecap='round'>
      {Array.from({ length: 7 }, (_, index) => {
        const offset = index - 3;
        const swing = Math.sin(index * 1.5) * 10;
        const path = `M0 ${22 + offset * 5} C38 ${22 - offset * 7 + swing} 52 ${22 + offset * 6 - swing} 79 ${22 + offset * 2} S113 22 132 22`;
        return (
          <g key={index}>
            <path d={path} opacity='0.34' strokeWidth='1.1' />
            <path
              className='ripple'
              d={path}
              strokeWidth={index % 2 ? 1.8 : 1.2}
              strokeDasharray='3 19 14 18'
              pathLength={108}
              style={{ animationDelay: `${-index * 0.47}s`, animationDuration: `${2.1 + (index % 3) * 0.55}s` }}
            />
          </g>
        );
      })}
    </svg>
  );
}

function Blocks() {
  return (
    <>
      {Array.from({ length: 18 }, (_, index) => {
        const lane = index % 3;
        const size = lane === 1 ? 5 : 2 + (index % 4);
        return (
          <rect
            key={index}
            x={Math.floor(index / 3) * 14 + ((index * 7) % 9)}
            y={22 + (lane - 1) * 7 - size / 2}
            width={size}
            height={size}
            rx={0.8}
            opacity={lane === 1 ? 0.85 : 0.2 + (index % 5) * 0.1}
          />
        );
      })}
    </>
  );
}

function Jet() {
  return (
    <>
      {[0, 1, 2].map(lane =>
        [0, 1, 2].map(column => {
          const length = 11 + ((column + lane) % 3) * 5;
          return (
            <g key={`${lane}-${column}`} transform={`translate(${column * 28 + (lane * 5) % 7} ${12 + lane * 10})`} opacity={lane === 1 ? 1 : 0.68}>
              <rect y='-2' width={length} height='5' opacity='0.8' />
              <path d={`M0 -2 l3 -2 h${length} l-3 2 Z`} opacity='0.45' />
              <path d={`M${length} -2 l3 -2 v5 l-3 2 Z`} />
            </g>
          );
        })
      )}
    </>
  );
}

/** Repeating user-space tiles keep square packets square even in very wide split panes. */
function Current({ id, jet = false }: { id: string; jet?: boolean }) {
  return (
    <>
      <defs>
        <pattern id={`${id}-tile`} width={packetWidth} height='44' patternUnits='userSpaceOnUse'>
          <g fill='white'>{jet ? <Jet /> : <Blocks />}</g>
        </pattern>
        <mask id={`${id}-mask`} x='0' y='0' width='100%' height='44' maskUnits='userSpaceOnUse'>
          <rect className={jet ? 'jet' : 'blocks'} width={`calc(100% + ${packetWidth}px)`} height='44' fill={`url(#${id}-tile)`} />
        </mask>
      </defs>
      <rect y='21.5' width='100%' height='1' fill={`url(#${id})`} opacity='0.2' />
      <rect width='100%' height='44' fill={`url(#${id})`} mask={`url(#${id}-mask)`} />
    </>
  );
}

export const DataStream = memo(function DataStream({ start, end }: { start: number; end: number }) {
  const id = useId();
  return (
    <Box
      aria-hidden
      sx={{
        pointerEvents: 'none',
        position: 'absolute',
        insetInline: 0,
        top: '50%',
        transform: 'translateY(-50%)',
        display: 'flex',
        alignItems: 'center',
        '@media (prefers-reduced-motion: no-preference)': {
          '& .ripple': { animation: `${ripple} 2s linear infinite` },
          '& .blocks': { animation: `${advance} 2.8s linear infinite` },
          '& .jet': { animation: `${advance} 1.4s linear infinite` },
        },
      }}
    >
      <svg width='100%' height='44'>
        <defs>
          <linearGradient id={`${id}-in`}>
            <stop stopColor='var(--spring)' stopOpacity='0' />
            <stop offset='0.42' stopColor='var(--spring)' stopOpacity='0.8' />
            <stop offset='1' stopColor='var(--spring)' />
          </linearGradient>
          <linearGradient id={`${id}-stream`}>
            <stop stopColor='var(--spring)' />
            <stop offset='0.5' stopColor='var(--channel)' />
            <stop offset='1' stopColor='var(--jet)' />
          </linearGradient>
          <linearGradient id={`${id}-out`}>
            <stop stopColor='var(--jet)' />
            <stop offset='0.65' stopColor='var(--jet)' />
            <stop offset='1' stopColor='var(--jet)' stopOpacity='0.06' />
          </linearGradient>
        </defs>
        <svg width={`${start}%`} height='44'>
          <Inlet gradient={`${id}-in`} />
        </svg>
        {start < end && (
          <svg x={`${start}%`} width={`${end - start}%`} height='44'>
            <Current id={`${id}-stream`} />
          </svg>
        )}
        <svg x={`${end}%`} width={`${100 - end}%`} height='44'>
          <Current id={`${id}-out`} jet />
        </svg>
      </svg>
    </Box>
  );
});
