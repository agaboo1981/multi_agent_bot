import Link from "next/link";
import { FOOTER_PRODUCT_LINKS, PLACEHOLDER_LINKS, PRODUCT_NAME, SITE } from "@/lib/site";

const currentYear = new Date().getFullYear();

export function SiteFooter() {
  return (
    <footer className="bg-aurora-surface px-[var(--gutter)] py-[var(--section-y)] text-aurora-ink">
      <div className="mx-auto w-full max-w-[var(--max-width)]">
        <div className="grid gap-10 md:grid-cols-[1.5fr_1fr_1fr]">
          <div>
            <p className="text-[1.25rem] font-medium tracking-tight">{PRODUCT_NAME}</p>
            <p className="mt-3 max-w-sm text-[0.95rem] leading-6 text-aurora-muted">
              A personal AI operating environment. One User Twin coordinating specialist AI teams to turn ideas into
              real work.
            </p>
          </div>

          <nav aria-label="Product">
            <h2 className="text-[0.95rem] font-medium">Product</h2>
            <ul className="mt-4 space-y-2 text-[0.95rem] text-aurora-ink/90">
              {FOOTER_PRODUCT_LINKS.map((link) => (
                <li key={link.href + link.label}>
                  <Link href={link.href} className="transition-colors hover:text-aurora-ink">
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          <nav aria-label="Company">
            <h2 className="text-[0.95rem] font-medium">Company</h2>
            <ul className="mt-4 space-y-2 text-[0.95rem] text-aurora-ink/90">
              <li>
                {/* About placeholder; no invented details. */}
                <Link href={PLACEHOLDER_LINKS.about.href} title={PLACEHOLDER_LINKS.about.note} className="transition-colors hover:text-aurora-ink">
                  {PLACEHOLDER_LINKS.about.label}
                </Link>
              </li>
              <li>
                {/* Contact placeholder; no invented address/email/phone. */}
                <Link href={PLACEHOLDER_LINKS.contact.href} title={PLACEHOLDER_LINKS.contact.note} className="transition-colors hover:text-aurora-ink">
                  {PLACEHOLDER_LINKS.contact.label}
                </Link>
              </li>
              <li>
                <Link href={PLACEHOLDER_LINKS.privacy.href} title={PLACEHOLDER_LINKS.privacy.note} className="transition-colors hover:text-aurora-ink">
                  {PLACEHOLDER_LINKS.privacy.label}
                </Link>
              </li>
              <li>
                <Link href={PLACEHOLDER_LINKS.terms.href} title={PLACEHOLDER_LINKS.terms.note} className="transition-colors hover:text-aurora-ink">
                  {PLACEHOLDER_LINKS.terms.label}
                </Link>
              </li>
            </ul>
          </nav>
        </div>

        <p className="mt-10 text-[0.875rem] text-aurora-muted">
          © {currentYear} {SITE.name}. All rights reserved. Privacy Policy and Terms of Service are placeholders.
        </p>

        <p className="mt-4 max-w-4xl text-[0.875rem] leading-6 text-aurora-muted">
          Atmosphere photography:{" "}
          <a className="underline underline-offset-2 hover:text-aurora-ink" href="https://commons.wikimedia.org/w/index.php?curid=73811286" target="_blank" rel="noreferrer">
            &ldquo;Aurora&rdquo;
          </a>{" "}
          by Russo Francesco F R P I X C O M, CC BY 3.0;{" "}
          <a className="underline underline-offset-2 hover:text-aurora-ink" href="https://commons.wikimedia.org/wiki/File:Misty_forest_on_a_green_slope.jpg" target="_blank" rel="noreferrer">
            &ldquo;Misty forest on a green slope&rdquo;
          </a>{" "}
          by Mar Mkrtchyan, CC0;{" "}
          <a className="underline underline-offset-2 hover:text-aurora-ink" href="https://commons.wikimedia.org/w/index.php?curid=71443492" target="_blank" rel="noreferrer">
            &ldquo;Misty Forest&rdquo;
          </a>{" "}
          by Artem Kavalerov, CC0;{" "}
          <a className="underline underline-offset-2 hover:text-aurora-ink" href="https://commons.wikimedia.org/w/index.php?curid=4244099" target="_blank" rel="noreferrer">
            &ldquo;Moss macro&rdquo;
          </a>{" "}
          by User:Newt, CC BY-SA 3.0; all via Wikimedia Commons.
        </p>
      </div>
    </footer>
  );
}
