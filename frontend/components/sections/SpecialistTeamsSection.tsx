import { Reveal } from "@/components/visuals/Reveal";
import { SPECIALIST_TEAMS, PRODUCT_NAME } from "@/lib/site";

export function SpecialistTeamsSection() {
  return (
    <section id="features" className="bg-aurora-bg px-[var(--gutter)] py-[var(--section-y)]">
      <div className="mx-auto w-full max-w-[var(--max-width)]">
        <Reveal as="h2" className="max-w-2xl text-[clamp(1.9rem,1.4rem+1.8vw,3rem)] text-aurora-ink">
          Specialist AI teams, working as one
        </Reveal>
        <Reveal as="p" delay={0.06} className="mt-5 max-w-2xl text-[1.0625rem] leading-8 text-aurora-muted">
          Your Twin coordinates organised professional teams — not disconnected chatbot personalities. Each team has
          specialised responsibilities and collaborates with the others under {PRODUCT_NAME} to complete real work.
        </Reveal>

        <ul className="mt-12 space-y-10">
          {SPECIALIST_TEAMS.map((team, index) => (
            <Reveal as="li" key={team.id} delay={index * 0.06} className="grid gap-6 pt-8 md:grid-cols-[1fr_1fr_1fr]">
              <div>
                <h3 className="text-[1.25rem] font-medium text-aurora-ink">{team.name}</h3>
                <p className="mt-2 text-[0.98rem] leading-7 text-aurora-muted">{team.summary}</p>
              </div>
              <div>
                <h4 className="text-[0.95rem] font-medium text-aurora-ink">Responsibilities</h4>
                <ul className="mt-3 space-y-1.5 text-[0.95rem] leading-6 text-aurora-muted">
                  {team.responsibilities.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </div>
              <div>
                <h4 className="text-[0.95rem] font-medium text-aurora-ink">Collaboration output</h4>
                <ul className="mt-3 space-y-1.5 text-[0.95rem] leading-6 text-aurora-muted">
                  {team.deliverables.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              </div>
            </Reveal>
          ))}
        </ul>
      </div>
    </section>
  );
}
