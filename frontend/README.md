# Aurora Field frontend

A standalone public landing page for the Aurora Field product concept. Built with Next.js (App Router), TypeScript, Tailwind CSS, shadcn/ui, Lucide, and Framer Motion.

The backend in this repository is untouched. This app lives entirely in `frontend/` and runs independently.

## Requirements

- Node.js 22 or newer (built and verified on Node 26)
- npm 10 or newer

## Run locally

```bash
cd frontend
npm install
npm run dev
```

Open <http://localhost:3000>.

## Checks

```bash
npm run typecheck
npm run lint
npm run build
npm start
```

`npm run build` produces a fully static landing page.

## What is implemented

- Responsive header with product navigation, a placeholder Sign In, theme toggle, early-access CTA, and a mobile sheet menu.
- Hero: “One mind. An entire team.” with supporting copy, both CTAs, and an original SVG User Twin constellation.
- Meet Your User Twin: six highlights plus the constellation visual.
- Specialist AI Teams: Web Development, App Development, Marketing Strategy, Research, and Video Production.
- How It Works: three stages, from telling your Twin to reviewing results.
- Natural Interaction: Voice, Chat, and Hybrid.
- Final CTA: “Your ideas deserve more than another chatbot.”
- Footer with product and company navigation, placeholder Privacy/Terms links, copyright, and image credits.
- Dark mode by default; light mode uses the same layout with a light token set.
- Scroll reveals, a slow photographic drift, hover states, smooth scrolling, and `prefers-reduced-motion` support.

## Customise

| What | Where |
| --- | --- |
| Product name placeholder | `lib/site.ts` → `PRODUCT_NAME` |
| All section copy | `lib/site.ts` |
| Palette and theme tokens | `app/globals.css` |
| Metadata | `app/layout.tsx` |
| Section composition | `app/page.tsx` |
| Atmosphere imagery | `public/assets/` |
| Image credits | footer in `components/layout/SiteFooter.tsx` and `assets/credits.json` |

The product name is intentionally `[PRODUCT NAME]`. Replacing `PRODUCT_NAME` updates the header, footer, metadata, CTA copy, and form copy.

## Demo-only behaviour

The early-access form is a front-end demonstration:

- It validates an email address locally.
- It shows a 650 ms loading state and a success message.
- It does **not** call a server, send an email, or persist anything.

Sign In, About, Contact, Privacy Policy, and Terms of Service are placeholders. There is no authentication, dashboard, AI agent runtime, orchestration, database, subscription, payment, realtime, memory, cloud execution, or team-management feature in this app.

## Backend

No files in `multi_agent_system/`, `node_worker/`, or `rust_core/` were modified. The landing page does not import or call the backend.

## Image credits

Atmosphere photography is used decoratively and is not presented as product output:

- “Aurora” by Russo Francesco F R P I X C O M, CC BY 3.0, via Wikimedia Commons.
- “Misty forest on a green slope” by Mar Mkrtchyan, CC0, via Wikimedia Commons.
- “Misty Forest” by Artem Kavalerov, CC0, via Wikimedia Commons.
- “Moss macro” by User:Newt, CC BY-SA 3.0, via Wikimedia Commons.

Full source links are in the site footer and in `assets/credits.json`.
