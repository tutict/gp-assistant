---
name: 股选优
description: A research workbench for A-share and Hong Kong equities on Windows and Android.
colors:
  primary: "#D83D35"
  primary-deep: "#C83C36"
  primary-light: "#B82F2A"
  accent: "#F3C451"
  background-dark: "#101216"
  surface-dark: "#171A20"
  surface-raised-dark: "#21262E"
  text-dark: "#F0F3F6"
  muted-dark: "#A6AFBC"
  border-dark: "#2B313A"
  background-light: "#F5F6F8"
  surface-light: "#FFFFFF"
  text-light: "#18212B"
  muted-light: "#596675"
  border-light: "#DCE1E7"
  rise: "#FF7065"
  fall: "#35B779"
  warning: "#E7A33D"
typography:
  display:
    fontFamily: "Segoe UI, Microsoft YaHei UI, system-ui, sans-serif"
    fontSize: "22px"
    fontWeight: 700
    lineHeight: 1.15
    letterSpacing: "0"
  title:
    fontFamily: "Segoe UI, Microsoft YaHei UI, system-ui, sans-serif"
    fontSize: "17px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "0"
  body:
    fontFamily: "Segoe UI, Microsoft YaHei UI, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: "0"
  label:
    fontFamily: "Segoe UI, Microsoft YaHei UI, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "0"
  data:
    fontFamily: "Consolas, Cascadia Mono, ui-monospace, monospace"
    fontSize: "14px"
    fontWeight: 500
    lineHeight: 1.35
    letterSpacing: "0"
rounded:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "10px"
spacing:
  xs: "4px"
  sm: "8px"
  control: "12px"
  md: "16px"
  lg: "24px"
  xl: "32px"
components:
  button-primary:
    backgroundColor: "{colors.primary-deep}"
    textColor: "#FFFFFF"
    rounded: "{rounded.sm}"
    padding: "8px 16px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.text-dark}"
    rounded: "{rounded.sm}"
    padding: "9px 12px"
  input:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.text-dark}"
    rounded: "{rounded.sm}"
    padding: "8px 12px"
---

# Design System: 股选优

## 1. Overview

**Creative North Star: "Research Desk Terminal"**

The interface should feel like a focused research desk: quiet, structured, and built around evidence. It uses a restrained dark-first workbench, strong text contrast, compact controls, and a single disciplined red action color so data and status remain louder than decoration.

The system rejects marketing-page dramatics, generic finance neon, and noisy trading-software clutter. The design earns trust through consistent controls, visible states, and disciplined grouping.

**Key Characteristics:**
- Dense product UI with stable navigation, filters, result panels, and evidence blocks.
- Dark-first palette with a light mode equivalent, semantic rise/fall/warning colors, and no decorative gradients.
- 4px to 10px radii, thin borders, tonal layering, and shadows only for sticky or elevated overlays.
- Single sans family for UI, monospace only for codes, values, timestamps, and tabular data.

## 2. Colors

The palette is graphite surfaces, disciplined red actions, amber caution, and semantic red/green market states.

### Primary
- **Research Red**: used for primary actions, selected navigation, focus rings, and active stream/status markers.
- **Deep Research Red**: used for primary button fills and high-emphasis selected states.

### Secondary
- **Audit Amber**: used for warnings, incomplete data, stale cache, and settings that require review.

### Neutral
- **Graphite Background**: the default dark canvas for long research sessions.
- **Panel Graphite**: main panels, drawers, cards, result blocks, and form surfaces.
- **Raised Graphite**: sticky headers, selected panels, popovers, and focused results.
- **Ink Text**: primary reading text on dark surfaces.
- **Muted Steel**: secondary labels, timestamps, helper text, and descriptions.
- **Workbench Line**: separators and component borders.

### Named Rules

**The One Action Color Rule.** Research Red is reserved for action, selection, focus, and progress. It is not decoration.

**The Gold Score Rule.** Gold is reserved for the composite score. Factor scores stay neutral white so the hierarchy remains unambiguous.

**The Semantic Market Rule.** Red and green only describe market direction or positive/negative evidence, and must be paired with text.

## 3. Typography

**Display Font:** Segoe UI with Microsoft YaHei UI and system fallbacks
**Body Font:** Segoe UI with Microsoft YaHei UI and system fallbacks
**Label/Mono Font:** Consolas with Cascadia Mono and generic monospace fallbacks for stock codes, values, timestamps, and tabular data

**Character:** The type system is technical without becoming terminal cosplay. Labels are compact and firm; prose is readable; data uses tabular figures and monospace rhythm.

### Hierarchy
- **Display and headline** use 22px on desktop and 20px on phones for page headings and key figures.
- **Title** uses 17px on desktop and 16px on phones for section headings.
- **Body** (400, 14px, 1.55): explanations, evidence summaries, and helper copy.
- **Label** (700, 12px, 1.3): form labels, navigation captions, badges, and metadata.
- **Data** uses 14px on desktop and 13px on phones, with tabular figures for comparable quantities.

### Named Rules

**The No Display Labels Rule.** Reserve the largest type for orientation and key results. Keep routine labels, buttons and table values compact.

## 4. Elevation

Depth is conveyed mostly by tonal layering and thin borders. Shadows are structural: sticky headers, floating drawers, mobile sheets, and open menus may use a defined shadow; ordinary panels stay flat.

### Shadow Vocabulary
- **Sticky Header** (`0 14px 34px rgba(3, 8, 13, 0.28)`): top app header and fixed mobile chrome.
- **Floating Sheet** (`0 24px 60px rgba(3, 8, 13, 0.38)`): mobile criteria drawer, menus, and modal-like overlays.
- **Raised Result** (`0 12px 28px rgba(3, 8, 13, 0.22)`): selected assistant/result details only.

### Named Rules

**The Flat-at-Rest Rule.** Routine modules do not use decorative shadow. Use border, tone, and spacing first.

## 5. Components

### Buttons
- Controls use a 6px radius with 4px for dense row actions.
- Primary actions use white text over research red with 8px by 16px padding. Allow 36–40px on desktop and at least 48px on phones.
- **Hover / Focus:** hover deepens the fill; focus uses a visible red ring; active state darkens without shifting layout.
- Secondary actions use neutral text with transparent or lightly outlined surfaces. Emphasize hover, selection and focus.

### Chips
- **Style:** muted tonal background, thin border, label-weight text.
- **State:** selected chips use red text and a stronger border; unselected chips stay neutral.

### Cards / Containers
- **Corner Style:** restrained rounded corners (8px to 10px).
- **Background:** Graphite or Raised Graphite depending on hierarchy.
- **Shadow Strategy:** no shadow at rest; use shadow only for selected, floating, or sticky contexts.
- **Border:** 1px Workbench Line, never a thick side stripe.
- **Internal Padding:** 12px to 16px for dense panels, 20px for large result modules.

### Inputs / Fields
- Inputs have a tonal fill, thin border, 6px radius and visible label.
- **Focus:** border shifts to red and receives a soft focus ring.
- **Error / Disabled:** error uses text plus semantic color; disabled states reduce opacity and remove pointer affordance.

### Navigation
- Above 1180px the desktop sidebar opens at 168px. Save the user's choice of a 64px icon rail under `stock-optimizer-sidebar-collapsed`. Use the rail at 769–1180px without changing that preference.
- Use five labeled bottom links on phones. Short landscape screens move navigation to the side. Respect safe areas and the visible keyboard viewport.

### Workspace layout
- **选股** keeps modes, applied conditions and results in reading order. Keep the table header in view while scrolling results. On mobile, preserve the applied snapshot until a draft is confirmed.
- **观察** places identity, quote date and risk before the chart. At 1100px of available width, allocate about 70% to the chart and 30% to its supporting metrics. Stack them on smaller screens.
- **回测** collapses the editor after a successful run. Preserve a summary of the completed request, separate any pending edits, and put validation warnings before performance figures.
- **消息** uses a 184px desktop stock list and up to 960px of reading space. Save the reader position while viewing evidence and restore it on return to the same stock.
- **研究助手** uses a 224px conversation list and an 800px reading column on desktop. Keep the input, mode and send controls reachable with a soft keyboard. Scroll wide tables and code locally.

Use the existing CSS layers and shared theme variables. Keep workspace adaptations scoped to their panels. Transitions run for 160–200ms and respect reduced motion.

### Result Panels
- **Style:** dense evidence-first content, consistent metric rows, explicit empty/loading/error states.
- **State:** loading shows skeleton or progress text; errors include source and recovery action where available.

## 6. Do's and Don'ts

### Do:
- **Do** keep the current conditions and data source visible near the working surface.
- **Do** use research red only for action, selection, focus, and progress.
- **Do** pair red/green market colors with text labels, arrows, or context.
- **Do** keep controls at 44px minimum touch target on mobile.
- **Do** keep mobile hit areas at least 44px in both density modes. Compact density only reduces non-interactive spacing; it never changes font size.
- **Do** preserve reduced-motion support and use motion only for state changes.

### Don't:
- **Don't** build marketing-style hero sections, decorative metric strips, or sales copy.
- **Don't** use purple-blue gradients, glassmorphism, glowing blobs, or ornamental background effects.
- **Don't** use thick side-stripe borders on cards or alerts.
- **Don't** rely on red/green alone to convey meaning.
- **Don't** write investment-advice language such as “必涨”, “稳赢”, “立即买入”, “目标价”, or “满仓”.
