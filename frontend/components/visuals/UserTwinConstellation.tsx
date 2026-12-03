"use client";

import { motion, useReducedMotion } from "framer-motion";
import { SPECIALIST_TEAMS, PRODUCT_NAME } from "@/lib/site";

// Original, code-drawn representation. No fake screenshot, no robot, no brain.
// A central User Twin node coordinating five specialist-team satellites.

const CENTER = { x: 260, y: 260 };

function satellites(count: number, radius = 196) {
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * Math.PI * 2 - Math.PI / 2;
    return {
      x: CENTER.x + Math.cos(angle) * radius,
      y: CENTER.y + Math.sin(angle) * radius,
    };
  });
}

export function UserTwinConstellation() {
  const reduce = useReducedMotion();
  const teams = SPECIALIST_TEAMS;
  const points = satellites(teams.length);

  return (
    <figure className="relative mx-auto w-full max-w-[34rem]" aria-labelledby="twin-caption">
      <div className="relative aspect-square w-full">
        <svg
          viewBox="0 0 520 520"
          className="relative z-10 size-full"
          role="img"
          aria-label={`${PRODUCT_NAME} User Twin at the centre, coordinating ${teams.length} specialist teams.`}
        >
          {/* Connective paths (organic, not UI rules). */}
          <g fill="none" stroke="var(--aurora-sage)" strokeOpacity="0.5" strokeWidth="1.5" strokeLinecap="round">
            {points.map((p, i) => (
              <motion.path
                key={teams[i].id}
                d={`M ${CENTER.x} ${CENTER.y} Q ${(CENTER.x + p.x) / 2 + (p.y - CENTER.y) * 0.08} ${
                  (CENTER.y + p.y) / 2 - (p.x - CENTER.x) * 0.08
                } ${p.x} ${p.y}`}
                initial={reduce ? undefined : { pathLength: 0, opacity: 0 }}
                animate={reduce ? undefined : { pathLength: 1, opacity: 0.5 }}
                transition={{ duration: 1.1, ease: [0.22, 1, 0.36, 1], delay: reduce ? 0 : 0.15 + i * 0.08 }}
              />
            ))}
          </g>

          {/* Specialist team satellites. */}
          {points.map((p, i) => (
            <motion.g
              key={teams[i].id}
              initial={reduce ? undefined : { opacity: 0, scale: 0.8 }}
              animate={reduce ? undefined : { opacity: 1, scale: 1 }}
              transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1], delay: reduce ? 0 : 0.5 + i * 0.08 }}
              style={{ transformOrigin: `${p.x}px ${p.y}px` }}
            >
              <circle cx={p.x} cy={p.y} r="34" fill="var(--aurora-surface)" stroke="var(--aurora-sage)" strokeOpacity="0.45" strokeWidth="1.5" />
              <circle cx={p.x} cy={p.y} r="11" fill="var(--aurora-forest)" />
            </motion.g>
          ))}

          {/* Central User Twin. */}
          <motion.g
            initial={reduce ? undefined : { opacity: 0, scale: 0.85 }}
            animate={reduce ? undefined : { opacity: 1, scale: 1 }}
            transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1], delay: reduce ? 0 : 0.05 }}
            style={{ transformOrigin: `${CENTER.x}px ${CENTER.y}px` }}
          >
            <circle cx={CENTER.x} cy={CENTER.y} r="92" fill="var(--aurora-deep)" />
            <circle cx={CENTER.x} cy={CENTER.y} r="92" fill="none" stroke="var(--aurora-sage)" strokeOpacity="0.5" strokeWidth="1.5" />
            <circle cx={CENTER.x} cy={CENTER.y} r="60" fill="none" stroke="var(--aurora-forest)" strokeOpacity="0.55" strokeWidth="1.5" />
            <circle cx={CENTER.x} cy={CENTER.y} r="24" fill="var(--aurora-forest)" />
            {/* Inner highlight. */}
            <circle cx={CENTER.x - 8} cy={CENTER.y - 8} r="7" fill="#ffffff" opacity="0.55" />
          </motion.g>
        </svg>

        {/* Non-SVG label for the central node. */}
        <span className="sr-only">Your Twin</span>
      </div>
      <figcaption id="twin-caption" className="mt-4 text-center text-sm text-aurora-muted">
        Illustrative: a personal User Twin coordinating specialist AI teams.
      </figcaption>
    </figure>
  );
}
