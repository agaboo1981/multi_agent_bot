// Single source of truth for product copy, specialist presets, and links.
export const PRODUCT_NAME = "Noa";

export const SITE = {
  name: PRODUCT_NAME,
  tagline: "Meet Noa.",
  description:
    "A personal AI operating environment. One personal intelligence that understands how you think, coordinates specialised AI teams, and turns your ideas into real work.",
  earlyAccessHref: "#early-access",
  exploreHref: "#how-it-works",
  teamsHref: "#features",
  signInHref: "/sign-in",
  signUpHref: "/sign-up",
  appHref: "/app",
} as const;

export type NavLink = { label: string; href: string };

export const NAV_LINKS: readonly NavLink[] = [
  { label: "Product", href: "#product" },
  { label: "Teams", href: "#features" },
  { label: "How It Works", href: "#how-it-works" },
];

export const FOOTER_PRODUCT_LINKS: readonly NavLink[] = [
  { label: "The platform", href: "#product" },
  { label: "Specialist teams", href: "#features" },
  { label: "How It Works", href: "#how-it-works" },
  { label: "Get Early Access", href: "#early-access" },
];

// Placeholders. Not real pages, contacts, or company details.
export const PLACEHOLDER_LINKS = {
  about: { label: "About", href: "#product", note: "Coming soon." },
  contact: { label: "Contact", href: "#early-access", note: "Join early access for updates." },
  privacy: { label: "Privacy Policy", href: "#early-access", note: "Privacy policy placeholder." },
  terms: { label: "Terms of Service", href: "#early-access", note: "Terms of service placeholder." },
} as const;

export const USER_TWIN_STORY = {
  lead: "Noa starts with one person: you.",
  paragraphs: [
    "Your User Twin learns what you're trying to achieve, how you like to work, and the context behind each project. It remembers the decisions, the tone, the details you'd otherwise repeat. It keeps the work moving in your direction.",
    "When there's real work to do, your Twin brings in the right specialists. Web, app, marketing, research, video. They plan, build, and execute together. Your Twin keeps them aligned, keeps you informed, and comes back when a decision needs you.",
  ],
  closing: "One running memory. One point of contact. A team that moves around you.",
} as const;

export type SpecialistTeam = {
  id: string;
  name: string;
  shortName: string;
  shapeLabel: string;
  accentHex: string;
  glowHex: string;
  imageSrc: string;
  samplePrompt: string;
  routeStatus: string;
  summary: string;
  responsibilities: readonly string[];
  deliverables: readonly string[];
};

export const SPECIALIST_TEAMS: readonly SpecialistTeam[] = [
  {
    id: "web-development",
    name: "Web Development",
    shortName: "Web Dev",
    shapeLabel: "SQUIRCLE",
    accentHex: "#9BC79F",
    glowHex: "#F3F8F3",
    imageSrc: "/assets/specialists/web-development.png",
    samplePrompt: "Build a dark-mode SaaS landing page with interactive pricing",
    routeStatus: "ROUTED -> WEB DEVELOPMENT · SQUIRCLE",
    summary: "Plans, builds, and refines websites and web apps as a coordinated team.",
    responsibilities: ["Product structure", "UI implementation", "Responsive behaviour", "Performance and accessibility"],
    deliverables: ["Site plans", "Working web pages", "Component systems", "Quality notes"],
  },
  {
    id: "app-development",
    name: "App Development",
    shortName: "App Dev",
    shapeLabel: "ORB",
    accentHex: "#2DD4BF",
    glowHex: "#CCFBF1",
    imageSrc: "/assets/specialists/app-development.png",
    samplePrompt: "Design a mobile onboarding flow with offline sync",
    routeStatus: "ROUTED -> APP DEVELOPMENT · ORB",
    summary: "Designs and builds native and cross-platform app experiences end to end.",
    responsibilities: ["App architecture", "Screens and flows", "State and data shape", "Release preparation"],
    deliverables: ["App flows", "Screen designs", "Implementation tasks", "Test checklists"],
  },
  {
    id: "research",
    name: "Research",
    shortName: "Research",
    shapeLabel: "CLOUD",
    accentHex: "#A78BFA",
    glowHex: "#EDE9FE",
    imageSrc: "/assets/specialists/research.png",
    samplePrompt: "Audit five competitors and synthesize pricing positioning",
    routeStatus: "ROUTED -> RESEARCH · CLOUD",
    summary: "Gathers and synthesises evidence so decisions rest on real findings.",
    responsibilities: ["Source gathering", "Competitive analysis", "Synthesis", "Briefing"],
    deliverables: ["Research briefs", "Source lists", "Comparisons", "Recommendations"],
  },
  {
    id: "marketing-strategy",
    name: "Marketing Strategy",
    shortName: "Marketing",
    shapeLabel: "DROP",
    accentHex: "#F59E0B",
    glowHex: "#FEF3C7",
    imageSrc: "/assets/specialists/marketing-strategy.png",
    samplePrompt: "Plan a 14-day product launch campaign and messaging deck",
    routeStatus: "ROUTED -> MARKETING STRATEGY · DROP",
    summary: "Turns a goal into positioning, messaging, and a concrete go-to-market plan.",
    responsibilities: ["Audience and positioning", "Messaging", "Channel planning", "Campaign structure"],
    deliverables: ["Positioning", "Messaging", "Campaign plans", "Content calendars"],
  },
  {
    id: "video-production",
    name: "Video Production",
    shortName: "Video",
    shapeLabel: "HEX",
    accentHex: "#F87171",
    glowHex: "#FEE2E2",
    imageSrc: "/assets/specialists/video-production.png",
    samplePrompt: "Script and storyboard a 60-second product launch film",
    routeStatus: "ROUTED -> VIDEO PRODUCTION · HEX",
    summary: "Plans, scripts, storyboards, and packages video work as an organised team.",
    responsibilities: ["Concept and script", "Storyboarding", "Shot lists", "Edit planning"],
    deliverables: ["Scripts", "Storyboards", "Shot lists", "Production plans"],
  },
];

export type WorkStage = { step: string; title: string; body: string };

export const WORK_STAGES: readonly WorkStage[] = [
  { step: "01", title: "Tell your Twin", body: "Explain what you want to accomplish, in your own words." },
  { step: "02", title: "Your teams collaborate", body: "The right specialists analyse, plan, and execute the work." },
  { step: "03", title: "Review the results", body: "Receive organised progress updates and completed deliverables." },
];

export type InteractionMode = {
  id: "voice" | "chat" | "hybrid";
  title: string;
  body: string;
  detail: string;
  previewLine: string;
  previewStatus: string;
};

export const INTERACTION_MODES: readonly InteractionMode[] = [
  {
    id: "voice",
    title: "Voice",
    body: "Have natural conversations and explain ideas aloud.",
    detail: "Speak naturally; your Twin listens, asks, and responds without you switching tools.",
    previewLine: "\"Keep the launch calm and technical — skip hype, lead with the live demo.\"",
    previewStatus: "VOICE CAPTURE · BRIEF UPDATED",
  },
  {
    id: "chat",
    title: "Chat",
    body: "Communicate through familiar text conversations.",
    detail: "Type, paste, refine, and revisit context in a clear conversation thread.",
    previewLine: "@web-dev refine the hero command bar and run accessibility contrast checks.",
    previewStatus: "THREAD · 2 SPECIALISTS ACTIVE",
  },
  {
    id: "hybrid",
    title: "Hybrid",
    body: "Talk while viewing and editing your project brief.",
    detail: "Talk and read or edit the brief side by side; your Twin keeps both in sync.",
    previewLine: "Brief v2 synced · Audience: Product teams · Tone: Direct, structured.",
    previewStatus: "LIVE SYNC · VOICE + BRIEF",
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
