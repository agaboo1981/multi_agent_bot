"use client";

import Image from "next/image";
import { useReducedMotion } from "framer-motion";
import { cn } from "cn";

type ReducedMotionVideoProps = {
  src: string;
  poster: string;
  alt: string;
  width: number;
  height: number;
  className?: string;
  priority?: boolean;
};

/**
 * Plays ambient Blender character loops while automatically falling back to the
 * crisp static PNG render when the user prefers reduced motion.
 */
export function ReducedMotionVideo({
  src,
  poster,
  alt,
  width,
  height,
  className,
  priority = false,
}: ReducedMotionVideoProps) {
  const reduceMotion = useReducedMotion();

  if (reduceMotion) {
    return (
      <Image
        src={poster}
        alt={alt}
        width={width}
        height={height}
        priority={priority}
        className={cn("object-cover", className)}
      />
    );
  }

  return (
    <video
      src={src}
      poster={poster}
      autoPlay
      loop
      muted
      playsInline
      aria-label={alt}
      className={cn("object-cover", className)}
    />
  );
}
