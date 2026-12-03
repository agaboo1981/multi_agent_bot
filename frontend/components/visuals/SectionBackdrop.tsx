import Image from "next/image";

type SectionBackdropProps = {
  src: string;
  priority?: boolean;
  /** Solid overlay supplied by the section, never a gradient. */
  overlayClassName?: string;
};

// A real, credited atmosphere photograph used as a section field.
// Decorative only: it is never presented as the product or the client's own work.
export function SectionBackdrop({
  src,
  priority = false,
  overlayClassName = "bg-white/90 dark:bg-aurora-obsidian/85",
}: SectionBackdropProps) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      <Image
        src={src}
        alt=""
        fill
        priority={priority}
        sizes="100vw"
        className="backdrop-drift object-cover"
      />
      <div className={`absolute inset-0 ${overlayClassName}`} />
    </div>
  );
}
