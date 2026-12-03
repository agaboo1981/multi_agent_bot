// Single source of truth for product copy and placeholders.
// Product name is intentionally a temporary placeholder. Replace `[PRODUCT NAME]`
// here once the final name is decided.
export const PRODUCT_NAME = "[PRODUCT NAME]";

export const SITE = {
  name: PRODUCT_NAME,
  tagline: "One mind. An entire team.",
  description:
    "A personal AI operating environment. One personal intelligence that understands how you think, coordinates specialised AI teams, and turns your ideas into real work.",
  earlyAccessHref: "#early-access",
  exploreHref: "#product",
} as const;

export type NavLink = { label: string; href: string };

export const NAV_LINKS: readonly NavLink[] = [
  { label: "Product", href: "#product" },
  { label: "How It Works", href: "#how-it-works" },
  { label: "Features", href: "#features" },
];

export const FOOTER_PRODUCT_LINKS: readonly NavLink[] = [
  { label: "The platform", href: "#product" },
  { label: "How It Works", href: "#how-it-works" },
  { label: "Features", href: "#features" },
  { label: "Get Early Access", href: "#early-access" },
];

// Placeholders. Not real pages, contacts, or company details.
export const PLACEHOLDER_LINKS = {
  signIn: { label: "Sign In", note: "Sign in placeholder — authentication not implemented." },
  about: { label: "About", href: "#", note: "About placeholder." },
  contact: { label: "Contact", href: "#", note: "Contact placeholder — no invented details." },
  privacy: { label: "Privacy Policy", href: "#", note: "Privacy policy placeholder." },
  terms: { label: "Terms of Service", href: "#", note: "Terms of service placeholder." },
} as const;

export type TwinHighlight = { title: string; body: string };

export const USER_TWIN_HIGHLIGHTS: readonly TwinHighlight[] = [
  { title: "Understands your goals and preferences", body: "Knows what you are trying to achieve and how you like to work." },
  { title: "Learns your working style over time", body: "Adapts to your rhythm, tone, and decisions as you use it." },
  { title: "Remembers important project context", body: "Carries context across a project so you do not repeat yourself." },
  { title: "Coordinates specialist teams", body: "Routes work to the right specialists and keeps them aligned." },
  { title: "Keeps you informed about progress", body: "Surfaces clear, organised updates as work moves forward." },
  { title: "Acts as your primary point of contact", body: "One consistent intelligence to talk to, instead of many tools." },
];

export type SpecialistTeam = {
  id: string;
  name: string;
  summary: string;
  responsibilities: readonly string[];
  deliverables: readonly string[];
};

export const SPECIALIST_TEAMS: readonly SpecialistTeam[] = [
  {
    id: "web-development",
    name: "Web Development",
    summary: "Plans, builds, and refines websites and web apps as a coordinated team.",
    responsibilities: ["Product structure", "UI implementation", "Responsive behaviour", "Performance and accessibility"],
    deliverables: ["Site plans", "Working web pages", "Component systems", "Quality notes"],
  },
  {
    id: "app-development",
    name: "App Development",
    summary: "Designs and builds native and cross-platform app experiences end to end.",
    responsibilities: ["App architecture", "Screens and flows", "State and data shape", "Release preparation"],
    deliverables: ["App flows", "Screen designs", "Implementation tasks", "Test checklists"],
  },
  {
    id: "marketing-strategy",
    name: "Marketing Strategy",
    summary: "Turns a goal into positioning, messaging, and a concrete go-to-market plan.",
    responsibilities: ["Audience and positioning", "Messaging", "Channel planning", "Campaign structure"],
    deliverables: ["Positioning", "Messaging", "Campaign plans", "Content calendars"],
  },
  {
    id: "research",
    name: "Research",
    summary: "Gathers and synthesises evidence so decisions rest on real findings.",
    responsibilities: ["Source gathering", "Competitive analysis", "Synthesis", "Briefing"],
    deliverables: ["Research briefs", "Source lists", "Comparisons", "Recommendations"],
  },
  {
    id: "video-production",
    name: "Video Production",
    summary: "Plans, scripts, storyboards, and packages video work as an organised team.",
    responsibilities: ["Concept and script", "Storyboarding", "Shot lists", "Edit planning"],
    deliverables: ["Scripts", "Storyboards", "Shot lists", "Production plans"],
  },
];

export type WorkStage = { title: string; body: string };

export const WORK_STAGES: readonly WorkStage[] = [
  { title: "Tell your Twin", body: "Explain what you want to accomplish, in your own words." },
  { title: "Your teams collaborate", body: "The right specialists analyse, plan, and execute the work." },
  { title: "Review the results", body: "Receive organised progress updates and completed deliverables." },
];

export type InteractionMode = { id: string; title: string; body: string; detail: string };

export const INTERACTION_MODES: readonly InteractionMode[] = [
  {
    id: "voice",
    title: "Voice",
    body: "Have natural conversations and explain ideas aloud.",
    detail: "Speak naturally; your Twin listens, asks, and responds without you switching tools.",
  },
  {
    id: "chat",
    title: "Chat",
    body: "Communicate through familiar text conversations.",
    detail: "Type, paste, refine, and revisit context in a clear conversation thread.",
  },
  {
    id: "hybrid",
    title: "Hybrid",
    body: "Talk while viewing and editing your project brief.",
    detail: "Talk and read or edit the brief side by side; your Twin keeps both in sync.",
  },
];

export const FINAL_CTA = {
  heading: "Your ideas deserve more than another chatbot.",
  body: `${PRODUCT_NAME} is one personal intelligence coordinating an entire team of specialists — so your ideas turn into organised, executed work, not just conversation.`,
} as const;

export const EARLY_ACCESS = {
  heading: "Get early access",
  body: `Join the early-access list for ${PRODUCT_NAME}. This form is demonstrative.`,
  note: "Demonstration only — no email is sent or saved. Backend integration is not implemented yet.",
} as const;
