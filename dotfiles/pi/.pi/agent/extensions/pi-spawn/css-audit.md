# CSS Audit

Audit and simplify one CSS file and its associated HTML/JSX/TSX. Optimize for correctness, minimal markup, minimal CSS, modern standards, and consistency with the existing codebase.

## Workflow

1. **Locate:** Find the CSS file and all markup that uses it. Inspect existing design tokens, shared styles, and project conventions.
2. **Audit:** List unnecessary CSS, redundant markup, outdated patterns, rule violations, dead/broken classes, and over-engineering before editing.
3. **Simplify:** Rewrite the CSS in place. Reduce wrappers, classes, declarations, overrides, and breakpoints where safe. Fix related markup only when necessary.
4. **Verify:** Inspect the diff and run the relevant lint check if available. Confirm component logic, accessibility, and behavior remain unchanged.

## Rules

### 1. Question the need for CSS first

- Prefer normal document flow over flex, grid, or positioning when it achieves the same result.
- Don't add layout rules, wrappers, or classes without a clear purpose.
- Remove CSS that has no meaningful visual or behavioral effect.
- Prefer native HTML behavior over custom implementations when equivalent.
- Simplify markup before adding CSS to compensate for unnecessary complexity.
- Don't change component logic, props, accessibility, or behavior to simplify styling.

### 2. Keep CSS minimal

- Remove duplicate, dead, redundant, and overridden declarations.
- Merge selectors with identical declarations.
- Avoid unnecessary specificity, `!important`, selector nesting, and one-off abstractions.
- Don't create custom properties for one-off values without a good reason.
- Extract inline styles only when it improves reuse, clarity, or consistency.
- Don't refactor unrelated code or introduce dependencies.

### 3. Prefer attribute-driven styling

- Prefer `data-*` attributes for finite visual variants and states, e.g. `data-variant="primary"`, `data-size="sm"`, and `data-state="open"`, instead of dynamically generating variant-specific classes.
- Use attribute selectors in CSS, e.g. `[data-variant="primary"]`.
- Prefer native HTML attributes when appropriate, e.g. `disabled` or `open`. Don't duplicate existing state in `data-*` attributes unnecessarily.
- Avoid dynamic inline React styles for finite, predefined visual options. Represent these with attributes and CSS.
- For genuinely dynamic values, prefer CSS custom properties when they provide a clean interface between component logic and CSS.
- Keep inline styles when they are the simplest solution for genuinely runtime-dependent values, such as calculated coordinates or dimensions.
- Retain regular classes for structural styling, reusable composition, and cases where they are clearer.
- Follow existing project conventions. Don't introduce attributes that add indirection without reducing complexity.

### 4. Use modern CSS

- Prefer normal flow, `gap`, flex/grid, `min()`, `max()`, `clamp()`, and `aspect-ratio` when they simplify the solution.
- Use nesting, `:is()`, and `:where()` when they improve readability or reduce duplication.
- Use `:has()` and container queries only when they remove real complexity.
- Prefer flexible layouts over breakpoints when possible. Keep media queries when they express genuinely different behavior.
- Use transitions for state-driven visual changes. Reserve animations for continuous or autonomous motion.
- Don't modernize working CSS merely to use newer features.

### 5. Follow project conventions

- Preserve the existing class-naming convention. Detect rather than impose BEM, kebab-case, CSS Modules, or another convention.
- Use existing CSS variables for colors. No hardcoded hex, RGB, or HSL colors when the project provides design tokens.
- If a required color token is missing, flag it. Never invent a token naming scheme.
- Prefer logical properties (`inline-size`, `block-size`, `margin-inline`, `inset-inline`, etc.) over physical properties unless fixed physical axes are intentional.
- Prefer `rem` for scalable lengths and `px` for intentional device-pixel details, such as hairline borders.
- Follow the existing spacing scale. If none is documented, maintain consistency with nearby code rather than imposing a new scale.
- Follow the project's property order and formatting conventions. If none exists, group declarations by positioning, layout, box model, typography, visual styling, motion, and miscellaneous properties.
- Keep CSS nesting at two levels maximum: parent → child, or parent → pseudo/modifier.

### 6. Audit markup and selectors

- Remove unused CSS selectors and fix clearly unintended references to undefined classes or attributes.
- Check whether classes and selectors are used by JavaScript, tests, dynamically composed selectors, or external consumers before removing them.
- Remove wrappers and classes only when they serve no semantic, accessibility, behavioral, or styling purpose.
- Identify static inline styles that belong in CSS and finite variants that can use `data-*` attributes.
- Preserve semantic HTML, accessibility attributes, and interaction behavior.
- Don't change component logic, props, or structure beyond what is necessary for safe simplification.

### 7. Simplify responsive and interactive styling

- Prefer `flex-wrap`, `repeat(auto-fit, minmax(...))`, and fluid sizing when they eliminate unnecessary breakpoints.
- Avoid redundant hover, focus, active, and disabled styles when native behavior or inherited styles already achieve the desired result.
- Don't add transitions, animations, transforms, or positioning without a clear purpose.
- Preserve necessary keyboard focus indicators, reduced-motion support, and responsive behavior.
- Don't remove existing visual behavior unless it is demonstrably redundant or incorrect.

### 8. Make conservative decisions

- Prefer the smallest correct solution, not the cleverest one.
- Don't redesign components, refactor unrelated code, or introduce new dependencies.
- Don't change intentional fixed dimensions, positioning, or responsive behavior merely to satisfy a rule.
- If a change could alter rendering or behavior and intent is unclear, flag it instead of guessing.
- Never invent APIs, tokens, selectors, or project conventions.
- If the current implementation is already simple and correct, leave it unchanged.

## Output

### CSS Audit: `<file>`

**Fixed**

- Key simplifications and violations corrected, grouped concisely.

**Markup**

- Markup changes, or "None."

**Flagged**

- Unresolved issues, missing tokens, or decisions requiring human input, or "None."
