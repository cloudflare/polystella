---
title: Translation checks and recovery
description: Understand warnings, failed translations, retries and what to fix before trying again.
aiGenerated: true
---

The bookshop sends `Hello, {{name}}!` for translation into `pt-PT`.
`Olá!` sounds natural, but the app has lost the place to insert the reader's
name. `Olá, {{name}}!` passes the placeholder check.

## What gets checked?

| Check                                                              | Example problem                                                       | What to do                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [Catalog messages](/concepts/catalog-messages/#checks)             | A placeholder disappeared or a plural branch is missing.              | Check the source syntax and the target locale's plural categories. |
| Protected formatting                                               | A translated paragraph lost an inline tag.                            | Check the source markup and inspect the reported segment.          |
| [Glossary entries](/concepts/glossaries/#checking-the-translation) | “basket” became “carrinho” when the preferred translation is “cesto”. | Check the approved wording and any allowed forms.                  |

A **warning** keeps the translation for review. A blocking problem must be
corrected before the translation can be accepted. Setting `warnOnly` on a
glossary entry affects only that entry. A missing placeholder still blocks
the message. Passing these checks cannot tell you whether “Return” means
`Voltar` or `Devolver`; give the model [context](/concepts/guidance/) and
review the wording.

## What happens automatically?

PolyStella can send the unresolved text back with a description of the
problem. A **retry** asks the same model. A **fallback** asks the next model
in a configured chain. Models share an attempt limit. A list of allowed
models alone does not set a fallback order.

A [permanent provider error](/providers/permanent-errors/) such as invalid
credentials needs a configuration fix. Rewording the message won't help.

## What can I keep?

- **Catalog:** [`translate-ui`](/cli/translate-ui/) keeps successful messages
  and leaves failed values empty. Fix the reported issue, rerun the command,
  then run [`polystella check-ui`](/cli/check-ui/).
- **Astro page or EmDash entry:** An unresolved blocking problem can fail
  the whole page or entry. Check the [Astro build report](/troubleshooting/missing-translations/)
  or the [EmDash admin UI](/emdash/admin-ui/) before trying again.
- **Core:** With `partialResults: true`, you can keep successful translations
  and inspect failed segments individually. A catalog result omits
  failed messages. Check the outcomes before publishing. For example, a
  program can act on `PLACEHOLDER_MISMATCH` while an editor reads which
  placeholder was missing.
