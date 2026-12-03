import { cn } from "cn";

type AuroraBackdropProps = {
  variant?: "top" | "center";
  showGrid?: boolean;
  className?: string;
};

export function AuroraBackdrop({
  variant = "top",
  showGrid = false,
  className,
}: AuroraBackdropProps) {
  return (
    <div className={cn("pointer-events-none absolute inset-0 overflow-hidden", className)} aria-hidden="true">
      <div
        className={cn(
          "absolute inset-0",
          variant === "top" ? "aurora-glow-top" : "aurora-glow-center"
        )}
      />
      {showGrid && <div className="obsidian-grid absolute inset-0" />}
    </div>
  );
}
