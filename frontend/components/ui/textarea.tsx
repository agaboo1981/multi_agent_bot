import * as React from "react"
import { cn } from "cn"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-[6.5rem] w-full rounded-xl border border-input bg-background px-3.5 py-2.5 text-base text-foreground transition-colors outline-none placeholder:text-subtle-foreground focus-visible:border-aurora-sage/70 focus-visible:ring-3 focus-visible:ring-aurora-sage/25 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive/60 aria-invalid:ring-3 aria-invalid:ring-destructive/30",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
