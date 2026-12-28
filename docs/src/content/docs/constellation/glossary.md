---
title: Review and publish a glossary
description: Choose a layer, approve shared draft edits and check the release consumers receive.
aiGenerated: true
---

## Set a preferred translation

Select **Bookshop** and `pt-PT` at the project level. Under **Preferred translations**, add `basket` → `cesto`. This applies to both the website and mobile app. For a brand name that should stay in English, use **Do not translate**. A preferred translation wins if the same term appears in both lists.

By default, matching respects capitalisation and looks for the exact form. Open **Matching** to preview what happens when you ignore capitalisation or match other forms. Use a style rule for instructions such as “Use European Portuguese.” Notes in **For Humans** stay out of model prompts.

## Check which entry applies

For the same rule, Constellation checks these layers in order:

1. Content source: `pt-PT`, then all locales.
2. Project: `pt-PT`, then all locales.
3. Shared: `pt-PT`, then global.

For example, a mobile rule for all locales overrides the project's Portuguese version of that rule. Open **Why this value?** to trace the result. Turn off an inherited entry for a specific source to keep the other sources unchanged.

## Publish or request approval

Edits go into a team draft. Review the affected sources and locales, including any pin warnings. If your [publish grants](/constellation/permissions/) cover all changes, publish them. Otherwise choose **Request approval** and explain the choice of `cesto`.

The approver checks the preview against the current published entries. If the impact changed, review the new preview and confirm again. Approval publishes the changes. Each affected source gets its own release; a pin can keep consumers on an older one.

If an inherited entry later changes, a local override may show **Needs review**. **Keep mine** clears the flag immediately with the right grant. **Use parent** removes the override in the draft; publish to apply it.
