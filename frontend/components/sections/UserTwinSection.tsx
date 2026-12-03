import { Reveal } from "@/components/visuals/Reveal";
import { SectionBackdrop } from "@/components/visuals/SectionBackdrop";
import { UserTwinConstellation } from "@/components/visuals/UserTwinConstellation";
import { USER_TWIN_HIGHLIGHTS, PRODUCT_NAME } from "@/lib/site";

export function UserTwinSection() {
  return (
    <section id="product" className="relative overflow-hidden bg-aurora-surface px-[var(--gutter)] py-[var(--section-y)]">
      <SectionBackdrop src="/assets/misty-forest-on-a-green-slope.jpg" />
      <div className="relative z-10 mx-auto grid w-full max-w-[var(--max-width)] gap-12 lg:grid-cols-[0.95fr_1.05fr]">
        <div className="lg:order-2">
          <Reveal>
            <UserTwinConstellation />
          </Reveal>
        </div>

        <div className="max-w-2xl lg:order-1">
          <Reveal as="h2" className="text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-aurora-ink">
            Meet your User Twin
          </Reveal>
          <Reveal as="p" delay={0.06} className="mt-5 text-[1.0625rem] leading-8 text-aurora-muted">
            At the centre of {PRODUCT_NAME} is a personal intelligence — your User Twin. It knows you, keeps you
            oriented, and coordinates specialist teams so you always have a single, informed point of contact.
          </Reveal>

          <ul className="mt-10 space-y-6">
            {USER_TWIN_HIGHLIGHTS.map((item, index) => (
              <Reveal as="li" key={item.title} delay={0.08 + index * 0.05} className="max-w-xl">
                <h3 className="text-[1.0625rem] font-medium text-aurora-ink">{item.title}</h3>
                <p className="mt-1.5 text-[0.98rem] leading-7 text-aurora-muted">{item.body}</p>
              </Reveal>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
