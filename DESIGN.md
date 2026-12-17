# Design

## Scenes
- **Day:** a parent holding her with one arm in a bright kitchen, checking what's next. Light theme by default; follows the phone's dark setting.
- **Night:** half asleep in a dark room at 3am. While she is down for the night, the Today screen switches to night mode on its own: near-black, amber text, no blue light, a dim toast, oversized buttons.

## Color (OKLCH, Restrained)
Warm neutrals tinted toward hue 70–85, plus one marigold accent used only for the primary action and the "now" line.
- Light: bg `0.975 0.008 85`, ink `0.25 0.016 70`, accent fill `0.85 0.145 86` with dark ink on it.
- Dark: bg `0.205 0.01 70`, ink `0.935 0.01 85`.
- Night: bg `0.135 0.008 60`, ink amber `0.76 0.09 72`, buttons `0.33 0.06 66`.
- No red anywhere, and no success or failure colours for her sleep. The only status colour is the small sync dot.

## Type
System UI stack (SF Pro on iPhone). Times are tabular. Big elapsed time at 2rem by day and 2.75rem at night. Labels use the small uppercase step with 0.04em tracking.

## Layout
- One column, max 34rem.
- Top: title, date, sync state, then a three-way segmented control (Today, Trends, Settings).
- Bottom: a fixed dock with the one main action (64px by day, 84px at night) and up to three secondary buttons, all in the thumb zone.
- Follow-ups (how she fell asleep, earlier by 5/10/15, feed type) open inside the dock as an inline panel, never a modal.
- The day is a timetable: time column, label, detail, and duration at the right.
  - Planned rows are lighter and marked with "~".
  - The "now" line is marigold.
  - Ghost times ("planned 9:30", struck through) show where the morning's plan drifted.
  - Play suggestions are italic gaps, not rows.

## Charts
Single-series bars (wakings, longest stretch), at most 24px wide with a 4px rounded top and a 2px gap between bars. A lighter bar plus a letter under it marks a day note. Tap a bar to see that night in a line under the chart. Every night is also listed in a table.

## Copy
Short and plain, with no em dashes. Suggested times are windows, labelled rules of thumb. Progress is compared with her own first week.
