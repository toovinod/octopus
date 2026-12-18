# Designing Octopus

**Show every proposed visual change before coding and wait for explicit approval.** This includes copy, icons, colors, spacing, loading states and motion. Show the current surface and proposed change at a comparable scale. A small annotated crop or layout sketch can be enough for a small change. For motion, show the sequence. State what stays unchanged. If the result needs a different direction, return for approval.

This is a review standard. The targets below still require a design review before implementation.

## Begin with the user's task

For a running child, the user needs to know who is working, which checkout is changing, whether input is needed and how to get back. Show those facts before adding metrics, decoration or another panel. For a setting, identify its scope and preview its effect. Remove any new label that repeats what the control already says.

## Tailwind only for new UI

Use Tailwind utilities in the component that renders the element. Choose semantic utilities such as `bg-background`, `text-muted-foreground` and `focus-visible:ring-ring`. Select complete class strings for each state so the scanner can discover them. Use the existing `cn` helper for conditional composition.

- Do not add plain CSS, CSS modules, new selectors in a global sheet, inline style objects, style tags or CSS-in-JS. Do not hide a new stylesheet behind a utility or edit existing CSS as a shortcut.
- Preserve the existing [Tailwind entry and theme tokens](packages/ui/src/styles/globals.css), [desktop accessibility and scrollbar rules](apps/web/app/desktop.css), [terminal imports](apps/web/app/layout.tsx) and [runtime palette application](apps/web/lib/settings.ts). Existing runtime measurements and third-party rendering are dependencies to preserve. They grant no exception for new work.
- If a required value or integration cannot be expressed through existing Tailwind utilities, stop before adding it. Explain the constraint, affected files and smallest exception, and ask for explicit approval. Visual approval alone does not approve an exception.

## Composition and states

Inspect the closest finished surface and [shared controls](packages/ui/src/components). For example, use an existing [Button](packages/ui/src/components/button.tsx) variant and size for a compact action. Let the parent own its placement. Add a shared variant only for a recurring control treatment. Keep a feature-specific composition in its feature. Preserve keyboard interaction, accessible names, focus restoration and disabled behavior.

Before showing a proposal, identify the primary action, where focus lands, how to leave and what happens if the operation fails. Show the small state that is easy to miss, such as a child awaiting approval after its parent stops producing text. Use the existing type scale. Reserve monospace for code, paths and aligned output. Avoid persistent motion when no state changes.

### Button hierarchy

Use the shared Button's existing variant names. Match size, icon alignment and spacing across equivalent actions. Keep the same role when an action moves into a narrower layout.

Follow the Factory reference for button shape. Use straight edges with a small corner radius across primary, secondary, tertiary and icon buttons. Avoid pill silhouettes. Review the shared geometry at actual size in the composer and settings before choosing a radius. Keep the hit area generous and the corners stable across interaction states.

| Role      | Variant     | Use                                                      | Hover                                                      |
| --------- | ----------- | -------------------------------------------------------- | ---------------------------------------------------------- |
| Primary   | `default`   | Main action such as Apply. At most one per action group. | Shift the filled surface while keeping the label legible.  |
| Secondary | `secondary` | Visible alternative such as Cancel.                      | Shift the quieter fill without competing with the primary. |
| Tertiary  | `ghost`     | Low-emphasis actions such as Copy or More.               | Reveal a subtle background inside the existing bounds.     |

Use `destructive` for a destructive confirmation. Keep hover, pressed, keyboard focus and persistent selection distinguishable. Hover never moves adjacent controls or commits a choice. Keep focus visible without a pointer. Disabled controls must reject activation and show no hover invitation. Give icon buttons an accessible action name.

### Feedback follows the operation

Use only states the operation can actually enter. An immediate local choice can go straight to selected. Avoid a spinner or success toast when the changed control already confirms the outcome.

| State      | Evidence                                         | Response                                                                                                                    |
| ---------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Pending    | Waiting for acceptance, a dependency or approval | Identify the wait when useful. Prevent duplicate submissions. Surface the approval action if available.                     |
| Processing | Execution has started                            | Describe the work in place. Show progress only if measured. Keep Stop reachable when supported.                             |
| Success    | The requested effect is confirmed                | Show the changed value or result. Add brief confirmation for invisible effects such as copying.                             |
| Error      | A known failure occurred                         | Identify what failed near the action. Preserve input and the last valid value. Offer a specific correction or a safe retry. |

Keep the action's width stable as feedback changes. Announce meaningful changes to assistive technology without moving focus on each update. If a connection drops after submission, check the outcome before offering retry. A queued task can be successfully submitted while its execution is still pending.

## New thread and first prompt

**Design target.** Today [OpenChat](apps/web/components/ChatView.tsx) renders the composer below the timeline even when empty. The [composer](apps/web/components/Composer.tsx) clears the submitted draft immediately and the [store](apps/web/lib/store.ts) retains failed sends separately. Preserve that recovery path.

1. **Empty thread.** Center the composer in the available conversation pane, accounting for open sidebars. Keep the Octopus mark quiet above it. Give the prompt the full first row. Group attachment and permission controls on the lower left, with the provider/model picker and Send on the right. Show both provider and model in the selection.
2. **Execution context.** Directly below, show machine, folder, current branch and optional Worktree in that order. Keep Local visible even when it is the only target. Include configured remote machines and available cloud machines as support ships. Follow the [machine selection rules](docs/proposals/machines.md). Revalidate folder, Git state, provider and model on target change. Discard stale responses from the previous machine. Preserve the draft. Never invent a branch or offer worktree creation outside a supported checkout.
3. **First send.** Keep the composer centered during validation. Prevent a second submission of the same prompt. On refusal keep text and attachments recoverable alongside the error without overwriting newer input. If acceptance is uncertain, reconcile with thread history before retrying.
4. **Accepted prompt.** Dock the same composer at the bottom of the conversation column as soon as the first prompt is accepted, even if queued. Keep the provider/model control accessible. Replace setup controls with the actual environment and checkout details in the thread context. If a worktree was created, show its branch and location. Keep the last message fully scrollable above the composer.
5. **Existing conversation.** Open directly in the docked layout. Loading history, reconnecting, stopping a run or receiving a provider error must not bring back the empty layout. Preserve focus and any follow-up draft through the transition. Respect reduced motion.

Review both layouts at narrow widths. Let the context row wrap before hiding the destination. Check a first prompt sent from [workspace creation](apps/web/components/NewWorkspaceDialog.tsx) as well as one typed in chat. Verify a rejected send, a queued send, a late reply after switching threads and a reload during streaming.

## Chat and tools

- A readable central column carries the reply. Keep the composer stable as output grows. Let wide code scroll inside its block. Preserve indentation, selection and copy fidelity. Keep table headings distinguishable from cells.
- Show the action while it runs, for example “Searching the web” with the actual target. On completion collapse routine detail into a duration and expandable history. Keep errors and approval requests visible with a next action. Never invent a provider activity or show private reasoning.
- Reserve the header of a fenced block for its language, copy action and any available view control. A plain text diagram needs a fixed-width font. A rendered diagram needs a source switch and readable failure state. Keep controls fixed while highlighting catches up.
- Offer message actions once the answer ends. Keep them keyboard reachable with accessible names. Preserve focus, text selection and the user's scroll position. Follow output only while the reader is at the end.
- A child row opens the correct attempt in the same conversation renderer. Show the parent route. Returning restores the draft and reading position. Separate working, needs input, failed and finished using text as well as color. Manual Settle stays distinct from archive, provider completion and PR status.

## Settings and themes

Aim for searchable grouped navigation and a narrow settings column. Align labels and concise descriptions on the left, controls on the right. Stack them when a long provider name or narrow window would clip content. Keep Back, focus restoration and keyboard traversal predictable. Show the target machine for provider changes.

[Palette derivation](apps/web/lib/palettes.ts), [stored defaults](apps/web/lib/settings.ts) and [syntax highlighting](apps/web/lib/highlightCode.ts) have different owners. The defaults currently depend on preset order. A saved value that fails the merged settings schema can reset unrelated preferences to defaults. Check an existing customized profile in disposable storage before changing the schema. [PalettePicker](apps/web/components/PalettePicker.tsx) imports Octopus JSON. Compatibility with another application's export requires a verified mapping.

### Appearance target

**Vercel is the default preset for a fresh profile.** Users can switch to any available preset in Settings → Appearance and keep their choice across launches. Preserve existing user choices on upgrade. Today [the picker](apps/web/components/PalettePicker.tsx) can change color mode when choosing a palette, and [the app](apps/web/components/App.tsx) applies the active palette. The current defaults are Octopus Ink and Octopus Paper.

- Keep System, Light and Dark separate from the preset. Changing a preset must preserve the chosen mode. In System, follow OS changes while retaining the preset. Resolve the default by stable identity so catalog sorting cannot change it.
- Follow the reference's Visual style rows for mode previews, a theme selector, accent, background, foreground and font, with advanced controls and reset below. In the scrollable preset menu show a type sample and name. Mark the active preset with a check even while another row is hovered or keyboard focused. Escape dismisses uncommitted navigation and restores focus to the trigger.
- The Vercel dark reference shows accent `#006EFE`, background `#000000`, foreground `#EDEDED` and Geist. Keep those values in preset data. Components consume semantic tokens. Verify light values, derived colors, font metrics and syntax colors separately.

The goal is the full Codex Appearance catalog. The screenshots show ChatGPT separately and these readable submenu entries, with gaps between scroll positions. Verify the inventory before claiming parity.

Absolutely, Ayu, Catppuccin, Dracula, Everforest, GitHub, Gruvbox, Linear, Lobster, Material, Matrix, Monokai, Night Owl, Nord, Notion, OG, One, Raycast, Rose Pine, Sentry, Solarized, Temple, Tokyo Night, Vercel, VS Code Plus and Xcode.

For replacement, inventory authorized exports and redistribution terms, map stable IDs and light/dark variants, then compare the same conversation and settings page side by side. Include sidebar, selection, hover, disabled, focus, terminal, diff, syntax and error colors. Validate imports as bounded data. Preserve saved custom colors and existing selections as recoverable user presets before retiring old defaults. Offer preview, cancel, reset and a fallback when a font is missing. Never execute imported CSS or scripts.

## Acceptance

For Appearance, start with a fresh profile, select a different preset, restart, then switch OS mode under System. Check that the selection survives and follows the mode. Import an invalid palette and verify that the previous selection and unrelated settings survive. Repeat with a customized profile from before the change.

Check normal and narrow widths, light and dark, keyboard-only use, reduced motion and long content. Exercise the relevant empty, loading, disconnected, blocked and error states. Compare actual captures with the approved reference at the same zoom. Check clipped labels, focus visibility, contrast and layout movement during updates. Report visual differences separately from functional test outcomes.
