# Frontend Development Guidelines

## Visual design

Plexus uses a compact, flat layout inspired by OMP Stats. Start with one page title and a toolbar. Group content with headings, alignment, spacing, and thin horizontal rules. Don't wrap every section in a card, and never put a card around a table that's already grouped. Save filled or raised surfaces for controls, menus, dialogs, and selected states.

- Use `PageHeader` and `PageContainer` for page alignment. Put page actions by the title, filters above results, and pagination below. On mobile, use compact rows with dividers instead of stacks of cards. Let wide tables scroll inside their own container, not the whole page.
- A dialog or drawer is already a surface. Inside it, use unfilled sections, disclosure rows with a chevron and a divider, and aligned repeatable rows. Indent expanded content only enough to show what it belongs to. Keep borders on actual controls, not on groups of controls. Verify editors with their nested sections expanded, not just the list pages behind them.
- Use the semantic tokens in `src/globals.css`: `bg-bg-surface`, `text-text`, `text-text-secondary`, `border-border`, and the status colors. Don't hardcode slate backgrounds, white foregrounds, or theme-specific hex values in components. Use neutral primary buttons; use accent colors for active navigation, focus, charts, and status. Don't rely on color alone to communicate status.
- Use the shared sans stack for headings, labels, and metric values. Use mono for IDs, code, and dense numeric columns; use tabular figures where numbers align. Avoid decorative gradients, colored shadows, and all-caps headings for long labels.
- Check both light and dark in the running app, with populated and empty states when possible. At phone width, check wrapping and horizontal overflow. Check keyboard focus and hover contrast in both themes.

## CSS and assets

- **Never import CSS files with Tailwind directives into `.ts` or `.tsx` files.**
- Build CSS with `@tailwindcss/cli` from `packages/frontend`: input `./src/globals.css`, output `./dist/main.css`. The existing `bun run build:frontend` command from the repository root handles this as part of the frontend build.
- Keep this directive in `packages/frontend/src/globals.css`:

  ```css
  @source '../src/**/*.{tsx,ts,jsx,js}';
  ```

- Put assets in `packages/frontend/src/assets/`.
- Import assets with static ES6 imports only; do not use dynamic asset paths.

## Tests

Frontend tests run with the rest of the suite via `bun test` from the repository root (`bun:test`; there is no per-package test script). Read [docs/TESTING.md](../../docs/TESTING.md) first.

- Tests that need `window`, `document`, `localStorage` or `navigator` call `useHappyDom()` once at the top level (`packages/frontend/test/happydom.ts`). It registers happy-dom for that file and unregisters it afterwards. Happy-dom replaces `fetch` and the stream classes, so a registration that outlives its file breaks backend tests running later in the same process. Do not register it as an import side effect, and do not stub `localStorage`/`document` by hand.
- Mock `fetch` with `spyOn(globalThis, 'fetch')`, never by assigning `globalThis.fetch`.
- Pure-logic tests that need no DOM (`format`, `normalize`, `modelList`, …) need no setup at all.

## Icons

**Do not use emoji characters in the codebase.** Instead, use Lucide icons from the `lucide-react` library.

For example, replace:

- `ℹ️` → `<Info />`
- `⚠️` → `<AlertTriangle />`
- `✅` → `<CheckCircle />`
- `❌` → `<X />`

Import icons from `lucide-react` and use them as React components.

## Quota Checker Configuration

Use the **`add-quota-checker`** skill for the complete checklist when adding a new quota checker type.
