---
version: alpha
name: Daylight Neon Desk
description: Light-first editorial gallery & real-time gift card price monitoring workspace inspired by Google Gemini 4 Neon Design Kit and Atmospheric Glass principles.
colors:
  canvas: "#F6F7F9"
  surface: "#FFFFFF"
  surface-subtle: "#F1F3F6"
  surface-hover: "#E8ECF2"
  primary: "#141517"
  on-primary: "#FFFFFF"
  secondary: "#4B5563"
  muted: "#6B7280"
  border-hairline: "#E5E7EB"
  border-strong: "#D1D5DB"
  accent-blue: "#2563EB"
  price-red: "#DC2626"
  save-green: "#059669"
  warn-amber: "#D97706"
  fiat-violet: "#6D28D9"
  dark:
    canvas: "#0E1015"
    surface: "#161922"
    surface-subtle: "#1E222E"
    surface-hover: "#272C3B"
    primary: "#F8FAFC"
    on-primary: "#0E1015"
    secondary: "#B6C0CF"
    muted: "#8B95A6"
    border-hairline: "#262B38"
    border-strong: "#384052"
    accent-blue: "#60A5FA"
    price-red: "#F87171"
    save-green: "#34D399"
    warn-amber: "#FBBF24"
    fiat-violet: "#A78BFA"
typography:
  display:
    fontFamily: Instrument Serif
    fontSize: 36px
    fontWeight: 400
    lineHeight: 1.05
    letterSpacing: -0.02em
  heading:
    fontFamily: Plus Jakarta Sans
    fontSize: 16px
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: -0.015em
  body:
    fontFamily: Plus Jakarta Sans
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1.5
    letterSpacing: 0em
  caption:
    fontFamily: Plus Jakarta Sans
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: 0em
rounded:
  sm: 10px
  md: 14px
  lg: 22px
  full: 999px
spacing:
  unit: 8px
  container-max: 1120px
  card-padding: 18px
  section-gap: 16px
motion:
  fast:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
  medium:
    duration: 240ms
    delay: 0ms
    timingFunction: cubic-bezier(0.22, 1, 0.36, 1)
components:
  floating-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    rounded: "{rounded.lg}"
    padding: "{spacing.card-padding}"
  pill-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.full}"
  pill-search:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    rounded: "{rounded.full}"
---

# Design System: Daylight Neon Desk

## Overview

Daylight Neon Desk pairs the luminous, airy gallery surface of the Gemini 4 Neon Design Kit with the precision of a real-time multi-currency gift card pricing workbench. The workspace opens directly into live controls and pricing without marketing banners, using soft ambient aurora edge tints, crisp floating white cards, solid near-black pill actions, and tabular numerals to keep high-frequency price comparison calm and immediate.

## Colors

- **Gallery Mist Canvas (`#F6F7F9`)**: Clean neutral backdrop framed by subtle, low-saturation radial aurora washes (sky blue, mint, warm apricot) around the top and perimeter.
- **Pure Floating Surface (`#FFFFFF`)**: Unified surface color for every primary card, including the pricing cockpit, country selector, denomination panel, and offer rows.
- **Obsidian Pill Primary (`#141517`)**: High-contrast solid pill background for active series tabs, selected countries/denominations, primary actions, and purchase links.
- **Pricing Crimson (`#DC2626`)**: Dedicated color for the reference CNY selling price so target retail numbers stand out immediately.
- **Savings Emerald (`#059669`)**: Dedicated positive signal for net margin, below-FX discounts, and in-stock status.
- **Sky Signal Blue (`#2563EB`)**: Clean Google-inspired accent for subtle highlights, focus indicators, and range/spec emphasis.

## Typography

Strictly limited to **2 font families** across the entire application per `gemini-frontend-design`:

- **Display Wordmark & Editorial Accents**: `Instrument Serif` for the refined editorial masthead wordmark.
- **Workspace UI & Numeric Data**: `Plus Jakarta Sans` (with PingFang SC / Microsoft YaHei CJK fallbacks) across all headings, controls, and prices, applying `font-variant-numeric: tabular-nums` on every numeric value so prices and ratios align vertically without introducing a third monospace family.
- Body sizes stay locked to 3 clear steps (`16px`, `14px`, `13px`) with zero `< 13px` text above the fold.

## Layout & Spacing

- Centered single-column vertical flow capped at `1120px` so users scan sequentially without side-column scrolling:
  1. Single-line sticky glass header + floating series pill dock
  2. Countries & Regions (integrated pill search bar + full flat chip grid, zero inner scroll)
  3. Face Value Denominations (full flat chip grid + compact custom input, zero inner scroll)
  4. Compact Pricing & Profit Cockpit (same white surface, crimson reference price, single-row net/gross margin summary, slim cost/fee/profit SVG bar)
  5. Live Offer Ranking List
  6. Restock Email Alerts & 15-Site Data Pipeline Matrix

## Elevation & Depth

- Subtle diffused gallery shadows (`0 1px 2px rgba(15,23,42,0.04), 0 10px 30px -10px rgba(15,23,42,0.07)`) combined with hairline `1px` borders separate floating cards from the luminous mist canvas without heavy dark drop shadows.
- Frosted translucent glass (`backdrop-filter: blur(18px)`) is reserved for the sticky header and floating series pill dock.

## Shapes

- Generous `22px` corners on primary cards, `14px` on inner control wells, and `999px` full pills on primary CTA buttons, the combined search capsule, active tabs, and interactive filter chips.

## Motion & Micro-interaction

- Explicit CSS transitions (`150ms–220ms cubic-bezier(0.22, 1, 0.36, 1)`) strictly on `transform`, `opacity`, `background-color`, `border-color`, and `color` (never `transition: all`).
- Tactile `scale(0.97)` press feedback on active buttons, hover styles gated behind `@media (hover: hover)`, immediate `:focus-visible` outlines, and full `@media (prefers-reduced-motion: reduce)` support.

## Voice & Content Strategy

- Direct, operational Chinese copy with zero marketing filler, zero pre-heading eyebrow kickers, zero decorative non-interactive badges, and zero emoji icons (all UI icons are unified `currentColor` inline SVGs).

## Components

- **Combined Search Capsule**: Full-pill white bar housing a solid obsidian count pill (`30 国`) beside an inline borderless search input.
- **Floating Pill Dock**: Translucent white pill bar housing the 4 brand series (`Apple / PlayStation / Xbox / Steam`) with an obsidian active pill.
- **Compact Pricing Cockpit**: Unified white card with crimson reference CNY price, inline net/gross margin readout, margin multiplier input, base-site selector, and slim SVG breakdown bar.

## Do's and Don'ts

- **Do** keep all data fetching URLs, GitHub Actions/Contents APIs, and pricing/margin formulas 100% untouched.
- **Do** keep country and denomination chips completely expanded without internal scrollbars.
- **Don't** add a third monospace font family or decorative eyebrow tags above headings.
- **Don't** add nested bordered cards inside cards; use subtle tint wells (`#F1F3F6`) and hairline dividers instead.
