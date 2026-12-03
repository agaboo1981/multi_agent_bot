import Link from "next/link";
import { NoaBrandMark } from "@/components/visuals/NoaBrandMark";
import { FOOTER_PRODUCT_LINKS, PLACEHOLDER_LINKS, SITE } from "@/lib/site";

const currentYear = new Date().getFullYear();

export function SiteFooter() {
  return (
    <footer className="border-t border-border bg-surface-1 px-[var(--gutter)] py-16 text-foreground">
      <div className="mx-auto w-full max-w-[var(--max-width)]">
        <div className="grid gap-10 md:grid-cols-[1.5fr_1fr_1fr]">
          <div>
            <NoaBrandMark href="/" />
            <p className="mt-4 max-w-sm text-[0.95rem] leading-6 text-muted-foreground">
              A personal AI operating environment. One User Twin coordinating specialist AI teams to turn ideas into
              real work.
            </p>
          </div>

          <nav aria-label="Product">
            <h2 className="font-mono text-[0.75rem] uppercase tracking-[0.12em] text-aurora-sage">Product</h2>
            <ul className="mt-4 space-y-2.5 text-[0.95rem] text-muted-foreground">
              {FOOTER_PRODUCT_LINKS.map((link) => (
                <li key={link.href + link.label}>
                  <Link href={link.href} className="transition-colors hover:text-foreground">
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          <nav aria-label="Company">
            <h2 className="font-mono text-[0.75rem] uppercase tracking-[0.12em] text-aurora-sage">Company</h2>
            <ul className="mt-4 space-y-2.5 text-[0.95rem] text-muted-foreground">
              <li>
                <Link
                  href={PLACEHOLDER_LINKS.about.href}
                  title={PLACEHOLDER_LINKS.about.note}
                  className="transition-colors hover:text-foreground"
                >
                  {PLACEHOLDER_LINKS.about.label}
                </Link>
              </li>
              <li>
                <Link
                  href={PLACEHOLDER_LINKS.contact.href}
                  title={PLACEHOLDER_LINKS.contact.note}
                  className="transition-colors hover:text-foreground"
                >
                  {PLACEHOLDER_LINKS.contact.label}
                </Link>
              </li>
              <li>
                <Link
                  href={PLACEHOLDER_LINKS.privacy.href}
                  title={PLACEHOLDER_LINKS.privacy.note}
                  className="transition-colors hover:text-foreground"
                >
                  {PLACEHOLDER_LINKS.privacy.label}
                </Link>
              </li>
              <li>
                <Link
                  href={PLACEHOLDER_LINKS.terms.href}
                  title={PLACEHOLDER_LINKS.terms.note}
                  className="transition-colors hover:text-foreground"
                >
                  {PLACEHOLDER_LINKS.terms.label}
                </Link>
              </li>
            </ul>
          </nav>
        </div>

        <div className="mt-12 flex flex-col justify-between gap-3 border-t border-border pt-6 text-[0.875rem] text-subtle-foreground sm:flex-row sm:items-center">
          <p>© {currentYear} {SITE.name}. All rights reserved.</p>
          <p className="font-mono text-[0.75rem] text-subtle-foreground">
            AURORA FIELD · OBSIDIAN EDITION
          </p>
        </div>
      </div>
    </footer>
  );
}
