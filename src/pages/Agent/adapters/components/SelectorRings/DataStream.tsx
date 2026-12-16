import { Box } from '@mui/material';
import { keyframes } from '@mui/material/styles';
import React, { memo, useId } from 'react';
import type { PickerGeometry } from './geometry';

const converge = keyframes`
  0%, 100% { transform: scaleY(1); }
  45% { transform: scaleY(.56); }
`;
const ripple = keyframes`from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; }`;
const tileWidth = 156;
const advance = keyframes`
  from { transform: translateX(-${tileWidth}px); }
  38% { transform: translateX(-${tileWidth * 0.77}px); }
  74% { transform: translateX(-${tileWidth * 0.18}px); }
  to { transform: translateX(0); }
`;
const launch = keyframes`
  from { transform: translateX(-48px); opacity: .15; }
  38% { opacity: 1; }
  to { transform: translateX(244px); opacity: .65; }
`;

function Inlet({ id }: { id: string }) {
  return (
    <svg width='100%' height='80' viewBox='0 0 200 80' preserveAspectRatio='none' fill='none' stroke={`url(#${id})`} strokeLinecap='round'>
      <defs>
        <linearGradient id={id} gradientUnits='userSpaceOnUse' x2='200'>
          <stop stopColor='currentColor' stopOpacity='0.06' />
          <stop offset='0.4' stopColor='currentColor' stopOpacity='0.76' />
          <stop offset='1' stopColor='currentColor' />
        </linearGradient>
      </defs>
      {[-1, 0, 1].map(band => (
        <g key={band} className='filaments' style={{ animationDelay: `${band * 1.6 - 2}s` }}>
          {Array.from({ length: 6 }, (_, index) => {
            const drift = (index - 2.5) * 3;
            const path = `M0 ${40 + band * 22 + drift} C48 ${40 - band * 19 + drift} 62 ${40 + band * 30 - drift} 104 ${40 + band * 9}
              S156 ${40 - band * 6 + drift} 200 ${40 + drift * 0.25}`;
            return (
              <g key={index}>
                <path d={path} strokeWidth='0.7' opacity='0.34' />
                <path
                  d={path}
                  className='ripple'
                  pathLength='100'
                  strokeWidth={index % 3 === 0 ? 1.45 : 0.8}
                  strokeDasharray='1 6 4 33 16 40'
                  strokeDashoffset={index * 13}
                  style={{ animationDelay: `${-index * 0.28 + band * 0.42}s`, animationDuration: `${2.35 + (index % 3) * 0.32}s` }}
                />
              </g>
            );
          })}
        </g>
      ))}
    </svg>
  );
}

/** Progress runs from loose squares to tightly grouped bars with extrusion near the outlet. */
function Packets({ id, progress }: { id: string; progress: number }) {
  const count = Math.round(11 - 6 * progress);
  const spacing = tileWidth / count;
  const extrusion = Math.max(0, progress * 5 - 2.5);
  return (
    <>
      {[-2, -1, 0, 1, 2].map(lane => {
        const depth = Math.abs(lane);
        const tile = `${id}-${lane}`;
        return (
          <g key={lane} opacity={0.92 - depth * (0.24 + progress * 0.18)}>
            <defs>
              <pattern id={tile} width={tileWidth} height='80' patternUnits='userSpaceOnUse'>
                {Array.from({ length: count }, (_, index) => {
                  const height = 4.5 - depth - index % 2;
                  const length = height + progress * (index % 3 === 0 ? 8 : 15);
                  const x = index * spacing + (index * 5 % 7) * (1 - progress);
                  const y = 40 + lane * (8 - progress) - height / 2;
                  return (
                    <g key={index} transform={`translate(${x} ${y})`} fill='currentColor' opacity={index % 3 ? 1 : 0.56}>
                      <rect width={length} height={height} rx='0.45' />
                      {extrusion > 0 && <path d={`M0 0 l${extrusion} ${-extrusion} h${length} v${height} l${-extrusion} ${extrusion} V0 Z`} opacity='0.48' />}
                    </g>
                  );
                })}
              </pattern>
            </defs>
            <rect
              className='packets'
              width={`calc(100% + ${tileWidth}px)`}
              height='80'
              fill={`url(#${tile})`}
              style={{
                animationDuration: `${2.8 - progress * 1.4 + depth * 0.42}s`,
                animationDelay: `${-1.7 - lane * 0.47 - progress}s`,
                transform: `translateX(${-72 + lane * 31}px)`,
              }}
            />
          </g>
        );
      })}
    </>
  );
}

function Jet({ id }: { id: string }) {
  return (
    <svg width='100%' height='80' viewBox='0 -40 180 80' preserveAspectRatio='none' fill='currentColor'>
      <defs>
        <linearGradient id={id}>
          <stop stopColor='currentColor' stopOpacity='0' />
          <stop offset='1' stopColor='currentColor' stopOpacity='0.65' />
        </linearGradient>
      </defs>
      {[-3, -2, -1, 0, 1, 2, 3].map(lane => {
        const depth = Math.abs(lane);
        const length = 42 - depth * 7;
        const height = 5 - depth * 0.8;
        // Stagger each fan by thirds so its three heads never leave the viewport together.
        const duration = lane < 0 ? 1.86 : lane > 0 ? 2.12 : 1.55;
        const phase = lane === 0 ? 0.64 : depth / 3 + (lane < 0 ? 0.15 : 0.31);
        return (
          <g key={lane} transform={`translate(0 ${lane * 4}) rotate(${lane * 2.1})`} opacity={0.96 - depth * 0.16}>
            <path d='M0 0 H180' stroke='currentColor' strokeWidth='0.7' opacity='0.3' />
            <g
              className='jet'
              style={{ animationDuration: `${duration}s`, animationDelay: `${-duration * phase}s`, transform: `translateX(${74 + lane * 19}px)` }}
            >
              <path d={`M-115 0 L0 ${-height / 2} V${height} Z`} fill={`url(#${id})`} />
              <path d={`M-82 -2 H${length * 0.5} M-44 ${height + 2} H${length}`} stroke='currentColor' strokeWidth='0.75' opacity='0.55' />
              <rect width={length} height={height} opacity='0.82' />
              <path d={`M0 0 l4 -2 h${length} l-4 2 Z`} opacity='0.46' />
              <path d={`M${length} 0 l4 -2 v${height} l-4 2 Z`} />
            </g>
          </g>
        );
      })}
    </svg>
  );
}

export const DataStream = memo(function DataStream({ layout }: { layout: PickerGeometry }) {
  const id = useId();
  const { firstX, lastX, pitch, width, count } = layout;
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
        color: 'var(--ring-color)',
        '@media (prefers-reduced-motion: no-preference)': {
          '& .filaments': { transformOrigin: '0 50%', animation: `${converge} 4.8s ease-in-out infinite` },
          '& .ripple': { animation: `${ripple} 2.4s cubic-bezier(.45,.07,.72,.75) infinite` },
          '& .packets': { animation: `${advance} 2.8s linear infinite` },
          '& .jet': { animation: `${launch} 2s cubic-bezier(.48,.05,.86,.55) infinite` },
        },
      }}
    >
      <svg width='100%' height='80'>
        <svg width={firstX} height='80'>
          <Inlet id={`${id}-in`} />
        </svg>
        {Array.from({ length: count - 1 }, (_, index) => (
          <svg key={index} x={firstX + index * pitch} width={pitch} height='80'>
            <Packets id={`${id}-stream-${index}`} progress={index / Math.max(1, count - 2)} />
          </svg>
        ))}
        <svg x={lastX} width={width - lastX} height='80'>
          <Jet id={`${id}-out`} />
        </svg>
      </svg>
    </Box>
  );
});
