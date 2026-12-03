import { SiteHeader } from "@/components/layout/SiteHeader";
import { SiteFooter } from "@/components/layout/SiteFooter";
import { HeroSection } from "@/components/sections/HeroSection";
import { UserTwinSection } from "@/components/sections/UserTwinSection";
import { SpecialistTeamsSection } from "@/components/sections/SpecialistTeamsSection";
import { HowItWorksSection } from "@/components/sections/HowItWorksSection";
import { NaturalInteractionSection } from "@/components/sections/NaturalInteractionSection";
import { FinalCtaSection } from "@/components/sections/FinalCtaSection";

export default function Home() {
  return (
    <>
      <SiteHeader />
      <main id="main" className="flex-1">
        <HeroSection />
        <UserTwinSection />
        <SpecialistTeamsSection />
        <HowItWorksSection />
        <NaturalInteractionSection />
        <FinalCtaSection />
      </main>
      <SiteFooter />
    </>
  );
}
